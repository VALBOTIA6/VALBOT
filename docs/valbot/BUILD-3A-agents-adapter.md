# BUILD 3A — Adaptador experimental de Agents API

## Alcance
Adaptador TypeScript aislado con transporte inyectable y eventos normalizados propios, no eventos nativos del SDK. Las pruebas utilizan exclusivamente respuestas ficticias y datos sintéticos. No existe cliente HTTP ni SDK de OpenAI en este adaptador; no consume API, no lee credenciales, no cambia rutas, no activa Executive y no ejecuta herramientas. El chat original y su proveedor permanecen sin cambios.

## Contrato de la prueba
- Primera interacción: start recibe instrucciones de VALBOT Público y el texto; el transporte simulado devuelve referencias de sesión y turno.
- Seguimiento: followUp utiliza la referencia de sesión almacenada y solo el nuevo mensaje.
- El adaptador enlaza cada chat a un propietario, controla una ejecución por chat, detecta mensajes duplicados y rechaza accesos cruzados.
- Ante una interrupción o salida no concluyente, bloquea nuevos envíos. reconcile consulta el resultado conocido sin reenviar la entrada. Si faltan los IDs, requiere intervención futura.
- Los estados y el bloqueo son únicamente en memoria y por instancia. No se garantiza persistencia tras reinicios, exclusión distribuida ni seguridad de producción. El propietario debe derivarse y validarse mediante autorización real en servidor antes de la futura integración.

## Pruebas
Node.js 24 recomendado. Ejecutar `pnpm test:agents` y `pnpm test:valbot` (o los scripts Node correspondientes). No necesitan red, base de datos ni credenciales. Son pruebas del contrato, no una evaluación de un LLM, del SDK real ni de un despliegue.

## Puerta de BUILD 3B (pendiente de autorización)
Consultar documentación oficial: https://developers.openai.com/api/docs/guides/agents-api/quickstart
Validar disponibilidad y coste, versión del SDK, permisos de aplicación y una conversación ficticia. Implementar un transporte real que traduzca eventos nativos, verifique el turno objetivo y recupere resultados guardados. Mantener el experimento sin sandbox si solo usa funciones y texto. No crear credenciales o ejecutar llamadas hasta recibir autorización independiente.

BUILD 3C requiere persistencia transaccional de sesiones/turnos, autenticación e identificación de propietarios, estrategia de recuperación y retención, selector de motor desactivado por defecto y pruebas de regresión. Nunca cambiar de motor ni reenviar un turno con estado incierto. El bloqueo preventivo de despliegue Vercel de la rama permanece intacto.
