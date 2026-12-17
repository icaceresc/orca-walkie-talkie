<p align="center">
  <img src="docs/flags/gb.svg" height="14" alt="Bandera del Reino Unido"> <a href="README.md">English</a> &nbsp;·&nbsp; <img src="docs/flags/py.svg" height="14" alt="Bandera de Paraguay"> <b>Español</b>
</p>

<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="panel/logo.svg"><img src="docs/logo-claro.svg" width="96" height="96" alt="Logo de Walkie Talkie for Orca"></picture></p>

<h1 align="center">Walkie Talkie for Orca</h1>

<p align="center"><b>Hablale a tus Bots de Orca con la voz y escuchá sus respuestas.</b><br>
Elegí un bot, hablá, enviá, escuchá: con el teclado o con un mando.<br>
Windows · Whisper local · DualSense opcional</p>

<p align="center">
  <a href="https://github.com/icaceresc/orca-walkie-talkie/releases/latest"><img alt="Última versión" src="https://img.shields.io/github/v/release/icaceresc/orca-walkie-talkie?sort=semver&style=flat-square&label=versi%C3%B3n&color=0078D4"></a>
  <a href="LICENSE"><img alt="Licencia MIT (dos archivos LGPL-3.0-only)" src="https://img.shields.io/badge/licencia-MIT%20%2B%20LGPL--3.0--only%20(2%20archivos)-6e7781?style=flat-square"></a>
</p>

Walkie Talkie for Orca es un plugin de [Orca](https://orca.dev). Pone un walkie-talkie para tus Bots en la
barra lateral derecha: el micrófono graba, Whisper convierte tu voz en texto en tu propia PC, el
texto va al bot que elegiste como un mensaje en su chat y la respuesta se lee en voz alta con la voz
de ese bot. El panel muestra lo que el bot escribió ahí, palabra por palabra.

## El ciclo

1. **Elegí un bot** con ◀ ▶ (los bots en pausa se saltan). Se dice su nombre y se muestra la misma
   imagen que usa Orca.
2. **Hablar** (Cuadrado): arranca el micrófono. Las palabras aparecen en la caja de mensaje mientras
   hablás. Lo que un bot estaba leyendo se corta en ese instante.
3. **Enviar** (Cuadrado otra vez): la grabación pasa a texto y va al bot. La Cruz también envía lo
   que ya está en la caja. El Triángulo mientras grabás frena y deja el texto sin enviar.
4. **El Círculo** siempre nombra lo que hace en ese momento: *Descartar* al grabar, *Callar* mientras
   se lee una respuesta, *Borrar* con un mensaje sin enviar. Sin nada que hacer, está apagado.
5. **Escuchar**: la respuesta se lee sola al llegar (lectura automática), entera, o de nuevo cuando
   quieras: el Triángulo la calla, y otra vez la empieza de nuevo. La velocidad se elige en el panel. En
   pantalla está siempre el último texto del chat en el que estás, entero y con su formato, aunque nunca
   le hayas hablado desde acá. Al cambiar de bot o de chat se muestra sin leerlo en voz alta.
6. **Respondé la pregunta de un bot con la cruceta y la Cruz.** Cuando un bot te pregunta algo en
   Orca, el panel muestra las opciones y lee la pregunta en voz alta (con la lectura automática
   activa). La opción recomendada empieza marcada. **Arriba / abajo** mueven entre las opciones,
   **izquierda / derecha** cambian a otra pregunta de la misma tarjeta (con su contador, "1 de 2")
   y la **Cruz** elige la opción resaltada; tras la última pregunta, la respuesta va al chat del
   bot. Si el bot permite varias opciones, la Cruz marca y desmarca y el **Triángulo** confirma las
   marcadas. Si ninguna opción está marcada como recomendada, la Cruz te pide moverte primero: no
   se elige nada a ciegas. El **Cuadrado** responde por voz la pregunta que se ve: lo que digas va
   como respuesta a esa pregunta, en el chat donde se hizo. El **Círculo mantenido** 0,6 segundos dice
   que no. Solo se responde la pregunta que se ve: con el panel cerrado ningún botón responde nada. El bot recibe la respuesta como un
   mensaje en ese chat, y lo que escribe ahí es lo que ves y escuchás; Orca deja el item en *Needs you* hasta que el propio bot lo mueva (no se
   encontró un comando para que un plugin responda la tarjeta como lo hacen sus respuestas rápidas).

El panel muestra un paso a la vez (Escuchando, Transcribiendo, Pensando, Hablando) con un color por
paso; la luz del mando sigue la misma familia de colores (mirá DualSense más abajo). Las respuestas se leen en español o en inglés, según
el idioma en que estén escritas.

### Qué hace cada botón

| Botón | Mientras grabás | El resto del tiempo |
| --- | --- | --- |
| □ Cuadrado | enviar | empezar a hablar |
| ✕ Cruz | enviar | enviar lo que hay en la caja, o elegir la opción resaltada de la pregunta de un bot |
| △ Triángulo | frenar y dejar el texto | volver a escuchar la respuesta / dejar de leer; confirmar las opciones marcadas de una pregunta múltiple |
| Cruceta ↑ ↓ | nada | mover entre las opciones de una pregunta (solo con el panel abierto) |
| Cruceta ← → | nada | cambiar de pregunta (solo con el panel abierto) |
| ○ Círculo | tirar el audio | dejar de leer / borrar lo de la caja |
| ○ Círculo, mantenido 0,6 s | tirar el audio | decir que no a la pregunta que se ve |
| Options, mantenido 0,6 s | frenar al agente | frenar al agente; al de un chat se lo pide |
| L1 / R1 | bot anterior / siguiente | bot anterior / siguiente |
| L2 / R2 | nada | chat anterior / siguiente del bot (solo con el panel abierto) |
| Touchpad | abrir / cerrar el panel | abrir / cerrar el panel (desde cualquier ventana) |

**Frenar a un agente.** Orca deja que un plugin interrumpa a un agente que corre en una terminal, no
el chat de un bot. Al agente de un chat se lo pide: si Orca muestra que está trabajando, le manda un mensaje
corto, en el idioma del chat, para que frene y espere. El panel dice «le pedí que frene», y que frenó solo
cuando Orca lo muestra. Si sigue durante dos minutos, también lo dice: usá el botón Detener de ese chat en Orca.

**Para quién son tus palabras.** El bot, el chat y la pregunta quedan fijos cuando empezás a hablar (o a escribir) y
acompañan a esas palabras hasta que se envían o se borran: L1 / R1 mientras hablás cambia lo que ves, no quién lo
recibe. Si la caja tiene palabras para algo distinto de lo que ves, una línea arriba dice para quién son y un botón las
pasa a lo que ves. Si la pregunta o el chat se cerró, no se envía nada y el panel lo dice. Mientras haya otra
pregunta a la vista, esas palabras esperan a un lado y la Cruz responde la pregunta. Sin pregunta a la vista, la Cruz que
sigue al aviso se las manda al mismo bot como mensaje; un reinicio, u otro bot, chat o pregunta, hace que el panel avise
de nuevo antes. Un mensaje que no pudo salir vuelve a la caja, y durante 0,6 segundos ningún botón lo envía ni lo borra.
Si Orca no lo confirmó, el plugin lo busca en el chat del bot: si está, espera su respuesta; si no está, podés
enviarlo de nuevo. Mientras Orca no sepa decirlo, el panel lo avisa y el mensaje no sale otra vez.

Condiciones: todos los botones salvo el touchpad actúan solo con Orca al frente (L1 y R1 también). Apretar el touchpad mientras grabás detiene la grabación y deja lo escuchado en la caja de mensaje. El touchpad
necesita que la tecla de abrir/cerrar (F13, o la libre que nombra el panel) esté registrada. La
Cruz responde la pregunta de un bot solo si la respuesta puede enviarse al chat donde se hizo. La
cruceta no hace nada con el panel cerrado (u oculto), así que nunca molesta en un juego; con el
panel abierto actúa como los demás botones.

### Con la capa abierta, solo el plugin oye el mando

Con la capa abierta, un botón apretado en el panel llegaría también al juego de atrás. El ajuste
**Controller while the overlay is open** aparta el mando por ese rato y lo devuelve al cerrarla. Viene
**desactivado**: cortar a un programa que ya tenía abierto el mando todavía no se probó en un dispositivo real.

- Necesita [HidHide](https://github.com/nefarius/HidHide) con el ocultamiento activado. El plugin oculta
  el mando virtual de DSX, y un DualSense por USB si HidHide deja que lo vea el lector del plugin (eso lo
  pide `scripts\install-pad.ps1`). Nunca cambia la lista de programas ni los interruptores de HidHide, ni DSX.
- **Un programa que ya tenía abierto el mando**, como un juego en marcha, lo sigue oyendo salvo que se
  reinicie el dispositivo, y Windows solo se lo permite a un administrador. Corré esto una vez, desde un
  clon de este repositorio, con una cuenta de administrador; Windows pide permiso:

  ```powershell
  powershell -NoProfile -File scripts\install-padlock.ps1
  ```

  Crea una tarea de Windows sin horario que solo puede reiniciar mandos virtuales de ViGEm y el DualSense.
  No hay ningún servicio. `-WhatIf` dice lo que hace y `-Remove` lo deshace. Sin eso, el panel avisa que
  esos programas siguen oyendo el mando.
- **Qué ve un juego**: su mando se desconecta al abrir la capa y vuelve al cerrarla. Muchos juegos se
  ponen en pausa, y algunos piden un botón. Las dos cosas tardan unos segundos.
- **Si Orca se cierra, falla o se cuelga**, un proceso chico que solo vive mientras la capa está abierta
  devuelve el mando, en unos 15 segundos como mucho si se colgó. Tras un corte de luz, lo hace el próximo
  arranque de Orca.
- **No cubre**: un mando Xbox real (nunca se toca); un DualSense por Bluetooth; un DualSense que otros
  programas leen directo mientras también corre DSX, salvo que DSX ya lo oculte; y un panel táctil o una
  palanca que DSX o Steam convierten en ratón o teclas, que va a la ventana de adelante: la capa. Steam
  Input se corta solo porque el propio Steam pierde el mando.
- Para comprobarlo: `scripts\pad\check-padlock.ps1` crea un mando virtual por un momento, lo abre como un
  juego y cuenta lo que recibe antes, durante y después de la capa.

## Requisitos

- **Windows 10 u 11** con Windows PowerShell 5.1 (viene incluido).
- **Orca 1.4.311 o más nuevo** (aplicación de escritorio) con al menos un Bot de Orca.
- **Python 3.10 o más nuevo**, para los motores locales (ver Instalación).
- **Whisper, local**: large-v3-turbo con [faster-whisper](https://github.com/SYSTRAN/faster-whisper),
  unos 1,6 GB. Corre en una GPU NVIDIA de 6 GB o más, o en la CPU. Con él, tu voz se convierte en
  texto en tu PC y no se envía a ningún lado. Sin él (no instalado, o por el ajuste) Hablar usa el
  dictado por voz de Windows (Win+H), que Microsoft documenta como reconocimiento de voz en línea
  (Azure Speech): tu voz se envía a Microsoft.
- **Internet** para las voces neuronales de Edge. Sin conexión, el español lo lee una voz local de
  Piper si está instalada (si no, se omite: nunca lo lee una voz en inglés) y el inglés las voces de
  Windows. El ajuste *Voces de Windows* también prueba primero la voz de Piper para el español.
- **Opcional, un DualSense** (USB o Bluetooth): el plugin lo lee directo y responde con vibración y
  un color de luz. **Opcional, [DSX](https://dsx.paliverse.com)**: si preferís que mapee botones a
  teclas, cada acción tiene su tecla (abajo).

## Instalación

**Desde el catálogo de plugins de Orca**: abrí los plugins de Orca, buscá *Walkie Talkie for Orca* e instalalo.
Mientras no aparezca ahí, o para probarlo desde el código:

```powershell
git clone https://github.com/icaceresc/orca-walkie-talkie
cd orca-walkie-talkie
orca plugin dev load .
```

Los scripts de abajo (motores locales, ayudante del DualSense) no forman parte de lo que instala el
catálogo: corrélos desde un clon de este repositorio (el comando de arriba), sin importar cómo
instalaste el plugin.

Aprobá lo que muestra. Pide su propio almacenamiento y ajustes, `workspace:read` para abrir su
buzón de respuestas (solo para un bot o una pregunta sin chat abierto) en el espacio de trabajo al frente, y `workspace:write` para ocultar la barra
lateral derecha cuando la tecla de abrir/cerrar cierra el panel. Abrí el panel **Walkie Talkie for Orca**
(ícono de bot) en la barra lateral derecha.

Después, una vez, instalá los motores locales (Whisper y la voz sin conexión):

```powershell
powershell -NoProfile -File scripts\install-stt.ps1
```

Se instalan en `%LOCALAPPDATA%\walkie\stt`, nunca dentro del repositorio (pip además guarda su
caché de descargas habitual en otro lado). Sin ellos, Hablar usa el dictado por voz de Windows
(Win+H), que es reconocimiento de voz en línea de Microsoft.

Para el DualSense, una vez (y otra vez al actualizar el plugin, con el plugin detenido):

```powershell
powershell -NoProfile -File scripts\install-pad.ps1
```

Mirá [DualSense](#dualsense) para saber exactamente qué cambia.

## Atajos

Todas las teclas son F13-F19 sin modificador, y las posee el plugin en todo Windows
(`RegisterHotKey`) una vez registradas (el registro lo dice), así que una pulsación nunca llega a
la ventana que está al frente. F14-F19 actúan solo con Orca al frente.

- **F13** abrir / cerrar el panel, desde cualquier ventana (también un juego sin bordes)
- **F14** bot anterior · **F15** bot siguiente
- **F16** hablar · **F17** enviar · **F18** escuchar / parar · **F19** Círculo

Las teclas F no escriben nada en ningún lado y pocos teclados las tienen, así que una herramienta
como DSX puede mapearles los botones del mando. Si otro programa ya usa F13, abrir/cerrar toma la
primera libre entre F20 y F24 y el panel dice cuál. Las acciones también están en la paleta de
comandos de Orca.

## DualSense

El ayudante `walkie-pad.exe` lo compila `scripts\install-pad.ps1` desde `scripts\pad\walkie-pad.cs`
con el compilador de C# que trae Windows (sin descargas). Lee el mando por HID y deja que el plugin
le responda:

- **La entrada es pasiva**: el ayudante lee su propia copia de cada reporte, así que otros
  programas y juegos ven exactamente lo mismo que antes.
- **La salida solo como respuesta**: unos pocos reportes, bastante menos de un segundo de
  vibración, y la luz se devuelve después; con el plugin en reposo no se escribe nada. Por
  Bluetooth el ayudante escribe solo cuando el mando ya está en modo completo.
- Colores de luz: azul escuchando, cian transcribiendo, violeta pensando, verde cuando llegó una
  respuesta (brevemente, cede ante el paso siguiente), rojo Círculo, ámbar "no hay nada que hacer".
  Cuadrado, Cruz, Triángulo y Círculo actúan solo con Orca al frente; el touchpad funciona desde
  cualquier ventana. Ajustes **Respuesta del DualSense** (vibración y luz,
  solo vibración, solo luz, apagada) y **fuerza de la vibración** (suave, media, fuerte).

Si [HidHide](https://github.com/nefarius/HidHide) oculta tu mando, el instalador agrega **ese
único programa** a la lista de aplicaciones de HidHide y no cambia nada más. Para comprobarlo,
corré `HidHideCLI.exe --app-list`; para deshacerlo, desactivá el plugin y corré
`scripts\uninstall-pad.ps1`, que ejecuta `--app-unreg` para ese archivo, borra el `.exe` y quita la carpeta del mando si queda vacía. Sin el
ayudante, o sin mando conectado, el plugin funciona igual que antes. Los reportes siguen el driver
`hid-playstation` de Linux como especificación; no se copió código.

## Capa sobre otras aplicaciones

Con un juego u otra aplicación al frente, la tecla de abrir/cerrar (**F13**, o el **panel táctil del
DualSense**) muestra el panel como una **capa encima de esa aplicación**, sobre una imagen
desenfocada y oscurecida de la pantalla donde se abrió, como el botón guía de una consola. Desde ahí
elegís un bot, hablás, enviás, escuchás y leés la respuesta y respondés las preguntas de un bot, con
las mismas teclas y botones que en Orca. Volvés a apretar la tecla (o **Esc**, o el botón de cerrar)
y estás de nuevo en el juego, con su ventana otra vez al frente.

- Es el mismo panel, en una ventana de Microsoft Edge (Chrome si no hay Edge) que el plugin abre con
  su propia carpeta de perfil, así que el perfil, las cookies y las extensiones de tu navegador no
  se tocan. La ventana la sirve el plugin solo en `127.0.0.1`, en un puerto al azar detrás de un
  token al azar, y solo mientras la capa está abierta; nada sale de tu PC.
- **La imagen de la pantalla** se toma cuando apretás la tecla, queda como un archivo en
  `%LOCALAPPDATA%\walkie\overlay`, se muestra detrás del panel y **se borra al cerrar la capa**.
  Es fija, no en vivo: el juego sigue corriendo atrás.
- Mientras está abierta, F14-F19 y los botones del DualSense actúan aunque Orca no esté al frente.
- Probada con Minecraft en ventana, en pantalla completa sin bordes y en su propio F11: la capa se
  dibuja encima de las tres y devuelve el foco al juego al cerrar.
- Funciona con **ventana y pantalla completa sin bordes**. Un juego en **pantalla completa
  exclusiva** no admite que otra ventana se dibuje encima: ahí la tecla vuelve a traer Orca al
  frente. Usá ventana o pantalla completa sin bordes.
- Si no se aparta el mando (más arriba), el juego lo sigue oyendo con la capa abierta: apretar Cuadrado
  en la capa también es un botón en el juego.
- El dictado con Whisper local funciona; el **dictado de Windows (Win+H)** necesita Orca al frente,
  así que apretá Win+H vos en el cuadro de mensaje de la capa, o usá Whisper local.
- El ajuste **Open key with another app in front** alterna entre la capa y el comportamiento de
  antes (traer Orca al frente).

## Ajustes

Ajustes → Plugins → Walkie Talkie for Orca.

- **Idioma de la interfaz**: el panel y los mensajes del propio plugin siguen el
  idioma de Orca (español para cualquier variante, inglés para el resto); este ajuste fuerza inglés o
  español. Los títulos de los comandos y esta página de ajustes quedan siempre en inglés: Orca no
  traduce el manifiesto de un plugin.
- **Open key with another app in front**: la capa sobre la aplicación (por defecto) o traer Orca al frente.
- **Dónde caen los mensajes**: el Home Chat del bot (por defecto) o un chat Walkie dedicado por bot.
- **Leer las respuestas en voz alta automáticamente**.
- **Cómo se captan tus palabras**: Whisper local (por defecto) o dictado de Windows. **Idioma que
  hablás**: español o inglés automático, o uno de los dos.
- **Motor de voz**: voces neuronales de Edge (por defecto) o voces de Windows. **Velocidad**,
  **Volumen**.
- **Una voz por bot**: se elige en el panel bajo el nombre del bot; hay catorce voces en español,
  cada una emparejada con una inglesa del mismo género.
- **La foto de un bot de un servidor vinculado** no está en esta computadora: poné una copia en
  `%LOCALAPPDATA%\walkie\avatars\<nombre>@<servidor>.png` (también jpg o webp).
- **Respuesta del DualSense** y **fuerza de la vibración**.

## Cómo funciona

La API de plugins de Orca no tiene métodos de bots, así que el worker maneja la CLI `orca`. Lo que decís
o escribís entra en el chat del bot como un mensaje tuyo (`orca agent send`), sin nada agregado;
`orca agent wait` avisa cuándo termina su turno y `orca agent read` da lo que escribió. Durante una hora
después de una respuesta se vuelve a mirar el chat, porque un bot puede decir «ya lo miro» y escribir el
resultado después.

Tu respuesta a la pregunta de un bot va igual, al chat que la hizo. Dos cosas siguen yendo por correo
(`orca orchestration send`): el primer mensaje a un bot que todavía no tiene chat, y la respuesta a una
pregunta cuyo chat está cerrado o que Orca no lista. Para eso se abre una pestaña de terminal chica
titulada "Walkie Talkie for Orca", que se queda hasta una hora después de la última respuesta; dejala
abierta mientras esperás.

Orca le da a un plugin solo la parte más nueva de un chat. Si el último texto quedó más
atrás, después de muchísimas herramientas seguidas, el panel dice que no lo pudo leer: está en su chat. Un ayudante de
PowerShell reproduce el audio, otro tiene las teclas globales, y un proceso de Python graba el
micrófono y corre Whisper (se descarga de memoria tras 10 minutos sin uso). La lógica del ciclo
(`src/core.ts`) no importa nada de Orca.

## Privacidad

Con Whisper local (el valor por defecto una vez instalado) tu voz se convierte en texto en tu PC y
no se envía a ningún lado. El dictado por voz de Windows (el respaldo, o el ajuste) es
reconocimiento de voz en línea de Microsoft (Azure Speech) y envía tu voz a Microsoft. Con las
voces de Edge (la opción por defecto), todo texto que el plugin lee en voz alta (respuestas, preguntas y opciones de un bot,
nombres de bots y frases cortas que se dicen al cambiar de bot) va al servicio de voz en línea de
Microsoft para convertirse en audio. Poné **Motor de voz** en *Voces de Windows* para que la
lectura quede en tu PC. Lo que le mandás a un bot (el texto de tu dictado y tus respuestas a sus
preguntas) llega a ese bot a través de Orca, como cualquier mensaje que escribas ahí. Nada más se
envía a ningún lado, y el plugin no tiene cuentas ni rastreo.

## Desarrollo

Node.js 22.18 o más nuevo. La configuración de TypeScript extiende los tipos que genera Orca,
así que generalos una vez:

```powershell
npm install
orca plugin types .    # genera los tipos (no se commitean)
npm test               # pruebas unitarias
npm run test:plugin    # orca plugin test
npx tsc -p .
orca plugin validate .
orca plugin check .
```

## Créditos y licencia

El token de voz de Edge (`src/speech/gec.ts`) y la lógica del socket vienen de
[Read Aloud for Orca](https://github.com/shu-vro/orca-read-aloud) de Shirshen (MIT), un port de
rany2/edge-tts. Esos dos archivos (`src/speech/gec.ts` y `edge.ts`) siguen bajo la LGPL-3.0-only
porque edge-tts tiene licencia LGPL-3.0; mirá [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) y
[licenses/](licenses). Los motores locales se instalan desde PyPI y Hugging Face, no vienen
incluidos: faster-whisper (MIT) con el Whisper large-v3-turbo de OpenAI (MIT), y
[Piper](https://github.com/OHF-Voice/piper1-gpl) (GPL-3.0, usado solo como programa de línea de
comandos instalado) con la voz es_AR-daniela-high (su ficha del modelo nombra el conjunto de datos
de origen y su licencia CC BY-SA 4.0).

El resto de Walkie Talkie for Orca se publica bajo la [licencia MIT](LICENSE).
