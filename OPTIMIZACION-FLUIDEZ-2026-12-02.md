# Fluidez de Offline - 2 de diciembre de 2026

## Causa y correccion

El pulso automatico de 2.5 segundos iniciaba nuevas sincronizaciones aunque
la anterior siguiera esperando. Cada una proyectaba el historial de facturas
y enviaba otro mensaje al worker. Ahora hay un solo pulso activo, incluida
renovacion de login, cola Offline, cola Apps Script e indicador. La exclusion
se conserva al reiniciar el temporizador y se libera con `finally`, tambien
si falla una etapa. El siguiente intervalo conserva los reintentos existentes.
Las sincronizaciones manuales y sus parametros force/retry permanecen independientes.

El inventario conserva su firma existente, ahora despues de normalizar
categorias, y actualiza el calculo del formulario al reutilizar filas. Se
mantiene la pintura progresiva existente y su pausa/reanudacion por seccion.

No cambian formulas, permisos, stock, identificadores, orden de colas, durabilidad
ni reglas del negocio. No hay nuevas dependencias de produccion ni migraciones.

## Evidencia

VM local con el codigo real del pulso y del envio, 20000 facturas y 12 ticks
mientras la primera sincronizacion sigue esperando:

| Medida | Antes | Despues |
| --- | ---: | ---: |
| Mensajes de sincronizacion automatica | 12 | 1 |
| Visitas a IDs del historial | 240000 | 20000 |
| Tiempo local de proyeccion y clonado | 391.98 ms | 51.18 ms |

Los tiempos son de una carga sintetica local y no garantizan una latencia de
red. La prueba verifica exclusion, recuperacion y conservacion de parametros.

## Prevencion de regresiones

Verificacion completa del repositorio: 466 pruebas aprobadas, cero fallos,
cancelaciones u omisiones, ademas de los escenarios internos de sincronizacion.
Incluye navegador y persistencia con dependencias exclusivas de QA. Revision
independiente sin hallazgos criticos o importantes.

`tests/offline-sync-pulse-performance.test.cjs` cubre red lenta, 12 ticks,
reinicio del temporizador, login pendiente/sin red, rechazo de las cuatro
etapas y recuperacion, limpieza del navegador y sincronizacion manual paralela.
`tests/inventory-render-reuse-browser.test.cjs` verifica 1500 filas, 50 renders,
foco, cambios dentro de objetos/filtros y pausa/reanudacion de pintura parcial.
Ambas se integran en el workflow de rendimiento existente, junto a sus pruebas
de cargas grandes y jornadas largas.

```text
node --test tests/offline-sync-pulse-performance.test.cjs
node --test --test-concurrency=1 --test-timeout=120000 tests/inventory-render-reuse-browser.test.cjs
```

La proteccion es determinista y usa los reintentos y presupuesto progresivo
existentes. Las pruebas automaticas evitan reintroducir estos casos; no cambian
reglas del negocio ni dependen de un supuesto autoaprendizaje.

## Distribucion

AppVersion `1.0.47`, cache de interfaz `v89` y recursos
`20261202-fluid-inventory-v1`. Se conservan las bases y colas existentes.
El push a main del instalador activa `build-installer-release.yml`, que compila
ese commit y verifica el instalador antes de marcar la release como latest.
La landing consulta releases/latest al cargar y al pulsar Descargar, por lo
que no requiere modificar sus enlaces. No subir un segundo ejecutable local
de esta version: las releases existentes son inmutables.
