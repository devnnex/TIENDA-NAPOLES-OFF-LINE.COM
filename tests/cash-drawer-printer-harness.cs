// Se compila junto al controlador real. No abre winspool ni una impresora.
public static class CashDrawerPrinterTests
{
    private sealed class Spooler : CashDrawerPrinter.ISpooler
    {
        public readonly System.Collections.Generic.List<string> Calls = new System.Collections.Generic.List<string>();
        public string FailAt;
        public byte[] Command;
        public System.Action BeforePage;
        private void Call(string name)
        {
            Calls.Add(name);
            if (FailAt == name) throw new System.InvalidOperationException(name);
        }
        public void Open(string name) { Call("open:" + name); }
        public void StartDocument() { Call("document"); }
        public void StartPage() { Call("page"); if (BeforePage != null) BeforePage(); }
        public void Write(byte[] command) { Command = command; Call("write"); }
        public void EndPage() { Call("end-page"); }
        public void EndDocument() { Call("end-document"); }
        public void Abort() { Call("abort"); }
        public void Close() { Call("close"); }
    }

    private static void Equal(string expected, string actual)
    {
        if (expected != actual) throw new System.Exception("Esperado: " + expected + "; obtenido: " + actual);
    }

    private static void Reject(string name, int pin)
    {
        var spooler = new Spooler();
        try { CashDrawerPrinter.Open(name, pin, spooler); }
        catch (System.ArgumentException)
        {
            Equal("", string.Join(",", spooler.Calls));
            return;
        }
        throw new System.Exception("Debe rechazar configuracion invalida antes de abrir la impresora.");
    }

    public static string Run()
    {
        Reject(null, 0);
        Reject("", 0);
        Reject("  ", 0);
        Reject("POS", -1);
        Reject("POS", 2);
        foreach (int pin in new int[] { 0, 1 })
        {
            var spooler = new Spooler();
            CashDrawerPrinter.Open("POS", pin, spooler);
            Equal("open:POS,document,page,write,end-page,end-document,close", string.Join(",", spooler.Calls));
            Equal("27,112," + pin + ",50,50", string.Join(",", spooler.Command));
        }
        string[] stages = { "open:POS", "document", "page", "write", "end-page", "end-document" };
        foreach (string stage in stages)
        {
            var spooler = new Spooler { FailAt = stage };
            bool rejected = false;
            try { CashDrawerPrinter.Open("POS", 0, spooler); }
            catch (System.InvalidOperationException error) { Equal(stage, error.Message); rejected = true; }
            if (!rejected) throw new System.Exception("No debe aceptar fallo en " + stage);
            int last = System.Array.IndexOf(stages, stage);
            string expected = string.Join(",", stages, 0, last + 1);
            if (last >= 2) expected += ",abort";
            if (last >= 1) expected += ",close";
            Equal(expected, string.Join(",", spooler.Calls));
        }
        double now = 1000;
        var delayed = new Spooler { BeforePage = delegate { now = 3000; } };
        bool expired = false;
        try { CashDrawerPrinter.Open("POS", 0, delayed, 2000, delegate { return now; }); }
        catch (System.TimeoutException) { expired = true; }
        if (!expired) throw new System.Exception("La preparacion RAW demorada debe respetar el plazo.");
        Equal("open:POS,document,page,abort,close", string.Join(",", delayed.Calls));
        return "RAW: ambos pines, validacion, seis fallos, cancelacion y cierre OK";
    }
}
