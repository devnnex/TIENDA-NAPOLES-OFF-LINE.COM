# Cuentas tecnicas

La migracion `20261202120000_developer_account_visibility.sql` prepara la
visibilidad y autorizacion de cuentas tecnicas en el backend compartido por
BCA y Offline. No crea cuentas ni contiene credenciales.

Las cuentas marcadas `is_developer` conservan el rol `boss` y pasan por el
login, hash de PIN, sesiones y permisos existentes. El listado de usuarios
las excluye para los demas empleados, incluidos otros jefes. Las RPC de
gestion tambien bloquean su modificacion o eliminacion por esos empleados.
Una cuenta tecnica no sustituye al ultimo jefe operativo del negocio.

El atributo se administra mediante SQL de mantenimiento, nunca con un
parametro del formulario o una condicion especial de contraseña en JavaScript.
La creacion de una cuenta concreta se entrega en SQL privado fuera del Git;
no publicar ese archivo. Ejecutar el SQL de activacion solo una vez en el
proyecto compartido, no una vez por cada cliente.

El cliente filtra tambien las listas guardadas y no guarda PIN de cuentas
tecnicas en la cache compartida de copiar credenciales. El primer login de
Offline sigue necesitando conexion para validar la cuenta con el servidor;
los accesos posteriores conservan su verificacion local existente.

La migracion tambien rechaza credenciales nulas/vacias en el login heredado:
un resultado SQL NULL de la comparacion nunca puede emitir una sesion. La
gestion usa una cerradura transaccional consultiva y revalida al actor al
adquirirla, conservando el ultimo jefe sin bloquear el login con un table lock.
El servidor Offline inscribe credenciales locales solo tras verificar el PIN
con Supabase y guarda el perfil canonico; ignora privilegios enviados por el
navegador. El iniciador instalado reemplaza servidores anteriores que no
declaren esta capacidad. Las pruebas no se conectan al backend de produccion.

La exclusion se refiere al listado operativo. Se conservan los responsables,
fechas y trazabilidad de las operaciones, y el acceso del propietario SQL.
No ejecutar pruebas de ventas ni alteraciones del negocio en produccion.

Las pruebas de Postgres y cliente se ejecutan en
`.github/workflows/developer-access-regression.yml` sin conexion a produccion.
