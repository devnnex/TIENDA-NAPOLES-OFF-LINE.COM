# Reducir Log Ingestion sin cambiar el negocio

La captura muestra 1.275 GB de 1 GB (127%). Es volumen de registros de servicios
Supabase, no numero de usuarios registrados ni de mensajes de chat. No se
puede identificar el servicio predominante solo con esa captura.

## Cliente

Ambas aplicaciones conservan eventos en vivo y escrituras inmediatos. Mientras
Realtime esta conectado, sus consultas periodicas de respaldo se espacian:

| Comprobacion en reposo | Antes | Ahora |
| --- | --- | --- |
| Chat visible conectado | cada 1.2 s | cada 5 s |
| Snapshot cliente conectado | cada 1.5 s | cada 5 s |
| Snapshot administrador conectado | cada 5 s | cada 15 s |
| Catalogo/usuarios con ambos canales sanos | cada 15 s | cada 60 s |

Los eventos de cambio, clics, reconexion y refrescos explicitos no esperan estas
ventanas. Al caer los canales vuelve el respaldo de 1.2/1.5 s existente. El
lector de solicitudes conserva su segundo de frecuencia incluso con Realtime.
La conciliacion periodica detecta un evento perdido en su siguiente intervalo,
mas largo mientras el canal se reporta conectado. No se cachean respuestas
dinamicas ni se difieren cobros o cambios de existencias.

Prueba de un minuto simulado: 50 a 10 lecturas del chat; 10 a 4 snapshots y
4 a 1 lecturas de catalogo/usuarios del administrador. Son recuentos de
peticiones en ese escenario, no un porcentaje garantizado del consumo mensual.

## Base de datos (aplicacion manual)

1. En Logs Explorer revisar origen y frecuencia de los logs en un periodo corto.
2. Ejecutar `diagnostics/20261202_log_ingestion.sql`, solo lectura.
3. `REDUCIR-LOGS.sql` es una politica opcional y acotada: solamente corrige
   overrides explicitos verbosos en los roles de API. Mantiene sentencias de
   modificacion, errores, warnings, pgAudit y eventos operativos existentes.
   Deja intactos valores predeterminados y ajustes globales/desconocidos.
   El primer resultado ofrece SQL para restaurar los valores anteriores.
4. Comparar la tendencia de los siguientes dias con trafico semejante. Lo ya
   consumido en el periodo no desaparece por cambiar la configuracion.

No se aplicaron cambios al servidor desde esta sesion: la cuenta disponible
no tiene permisos de administracion del proyecto. La politica puede no cambiar
nada si los roles ya usan valores normales; los logs de API/Realtime/Storage
se reducen evitando trafico redundante y no con log_duration de Postgres.
No se eliminan registros del negocio ni responsables para reducir esta cuota.

Fuentes oficiales:
- https://supabase.com/docs/guides/platform/manage-your-usage/logs-ingest
- https://supabase.com/docs/guides/database/postgres/postgres-log-config
