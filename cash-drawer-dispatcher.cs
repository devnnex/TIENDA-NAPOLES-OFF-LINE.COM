using System;
using System.Collections.Concurrent;
using System.Net;
using System.Threading;

// Accept HTTP requests independently of the PowerShell application loop. Only
// short operational drawer requests use the priority worker; printer discovery,
// login, file serving and backup work cannot stand ahead of a drawer pulse.
public sealed class CashDrawerDispatcher : IDisposable
{
    private readonly HttpListener listener = new HttpListener();
    private readonly BlockingCollection<HttpListenerContext> normal = new BlockingCollection<HttpListenerContext>(64);
    private readonly BlockingCollection<HttpListenerContext> priority = new BlockingCollection<HttpListenerContext>(16);
    private Thread receiver;
    public volatile bool PriorityReady;
    public bool IsListening { get { return listener.IsListening; } }

    public CashDrawerDispatcher(int port)
    {
        listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
    }

    public void Start()
    {
        listener.Start();
        receiver = new Thread(Receive);
        receiver.IsBackground = true;
        receiver.Name = "Napoles HTTP dispatcher";
        receiver.Start();
    }

    private void Receive()
    {
        try
        {
            while (listener.IsListening)
            {
                HttpListenerContext context = listener.GetContext();
                HttpListenerRequest request = context.Request;
                bool urgent = request.Url.AbsolutePath == "/__tienda_napoles_drawer" &&
                    (request.HttpMethod != "GET" || request.QueryString["status"] == "1");
                BlockingCollection<HttpListenerContext> queue = urgent ? priority : normal;
                // No unbounded backlog and no retry of potentially accepted pulses.
                if (!queue.TryAdd(context))
                {
                    try { context.Response.StatusCode = 503; context.Response.Close(); } catch { }
                }
            }
        }
        catch (HttpListenerException) { }
        catch (ObjectDisposedException) { }
        finally { normal.CompleteAdding(); priority.CompleteAdding(); }
    }

    private static HttpListenerContext Take(BlockingCollection<HttpListenerContext> queue)
    {
        try { return queue.Take(); }
        catch (InvalidOperationException) { return null; }
    }

    public HttpListenerContext GetContext() { return Take(normal); }
    public HttpListenerContext GetPriorityContext() { return Take(priority); }

    public void Stop()
    {
        PriorityReady = false;
        listener.Stop();
    }

    public void Close() { Dispose(); }

    public void Dispose()
    {
        PriorityReady = false;
        listener.Close();
        if (receiver != null && receiver != Thread.CurrentThread) receiver.Join(1000);
        HttpListenerContext context;
        while (normal.TryTake(out context)) { try { context.Response.Abort(); } catch { } }
        while (priority.TryTake(out context)) { try { context.Response.Abort(); } catch { } }
    }
}
