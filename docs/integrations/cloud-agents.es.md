# Agentes en la nube en tu servidor

[English](cloud-agents.md) · [Português](cloud-agents.pt-BR.md) · Español

Muse, Grok, ChatGPT y Claude pueden entregar trabajo directamente al Nirvana-OS de tu VPS. Lo pides en el celular, el trabajo se ejecuta en el servidor y el resultado vuelve a la conversación. Nirvana Desktop y tu computadora pueden estar apagados.

De eso se encarga un comando de Nirvana-OS en el servidor: `nrv cloud`. Abre una **puerta**: una dirección HTTPS tuya en la que cada agente entra con su propia clave, solo en los proyectos que elijas. La puerta existe desde Nirvana-OS 0.19.47.

## Elige el camino correcto

| Dónde debe ejecutarse el trabajo | Qué usar |
|---|---|
| En tu computadora | Nirvana en los agentes en la nube, en Nirvana Desktop |
| En el servidor, pedido por Muse, Grok, ChatGPT o Claude | Esta página: `nrv cloud` |
| En el servidor, pedido por ti en Nirvana Desktop | Tus servidores, por SSH, sin abrir nada a internet |
| En el servidor, pedido por un agente que ya se ejecuta en él (Hermes Agent, OpenClaw) | `nrv hosts add hermes` o `nrv hosts add openclaw`, en el servidor |

## Qué necesitas

- Una VPS con Linux y Nirvana-OS 0.19.47 o más nuevo. Para comprobarlo, ejecuta `nrv --version`. Para actualizar, `nrv update`.
- Al menos un programa de IA instalado y con la sesión iniciada **en el servidor**, como Claude Code o Codex. Es el que hace el trabajo.
- Una dirección HTTPS que llegue al servidor. Un subdominio tuyo es lo mejor; sin dominio, Tailscale Funnel te da uno gratis.

> **Usa un usuario solo para esto.** Cada trabajo se ejecuta con los permisos del usuario de Linux en el que está Nirvana-OS. Si ese usuario es `root`, el trabajo puede cambiar el servidor entero, y por eso `nrv cloud` no se abre como `root`. Crea un usuario común, sin `sudo`, con su propio Nirvana-OS, sus programas de IA y sus proyectos.

### Crea el usuario

Entra al servidor como administrador y ejecuta:

```bash
adduser nirvana
loginctl enable-linger nirvana
su - nirvana
```

La segunda línea mantiene la puerta abierta aunque no haya nadie conectado. Ya como `nirvana`, instala Nirvana-OS e inicia sesión en tu programa de IA:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
exec bash -l
nrv doctor
```

Si tu biblioteca está en `root`, cópiala al nuevo usuario, como administrador:

```bash
cp -r /root/squads /root/businesses /home/nirvana/
chown -R nirvana: /home/nirvana/squads /home/nirvana/businesses
su - nirvana -c '~/.local/bin/nrv index'
```

## Abre la puerta

1. **Crea el proyecto** en el que trabajarán los agentes, si aún no tienes uno:

   ```bash
   mkdir -p ~/proyectos/tienda && cd ~/proyectos/tienda && nrv init .
   ```

2. **Abre la puerta** con tu dirección. Cambia `nirvana.tusitio.com` por la tuya:

   ```bash
   nrv cloud open --address https://nirvana.tusitio.com
   ```

   La puerta pasa a ejecutarse como un servicio del usuario y vuelve sola cuando el servidor se reinicia. Escucha solo dentro del servidor, en `127.0.0.1:7788`. La primera vez, el comando avisa que la dirección aún no responde y muestra lo que falta: el próximo paso.

3. **Haz que la dirección llegue hasta ella**, por uno de los [tres caminos de abajo](#la-dirección-https).

4. **Compruébalo**:

   ```bash
   nrv cloud check
   ```

   Sale a internet, vuelve por tu dirección, confirma que quien respondió fue esta puerta y que, sin clave, nadie entra.

### La dirección HTTPS

#### Con un dominio tuyo (recomendado)

1. En el panel de tu dominio, crea un registro de tipo **A** con el nombre `nirvana` y la IP de la VPS.
2. Instala [Caddy](https://caddyserver.com/docs/install), que se encarga del certificado por su cuenta. En Ubuntu y Debian: `sudo apt install caddy`.
3. En el archivo `/etc/caddy/Caddyfile`, escribe:

   ```
   nirvana.tusitio.com {
       reverse_proxy 127.0.0.1:7788
   }
   ```

4. Ejecuta `sudo systemctl reload caddy`. Los puertos 80 y 443 de la VPS deben estar abiertos. El 7788 queda cerrado.

Si ya usas **nginx**, con el certificado listo, pon esto en el sitio de ese nombre:

```nginx
location / {
    proxy_pass http://127.0.0.1:7788;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
}
```

Si tu proxy se ejecuta en un contenedor (Traefik, Coolify, EasyPanel, Nginx Proxy Manager), no ve el `127.0.0.1` del servidor. Haz que la puerta escuche en la dirección interna de Docker, por lo general `172.17.0.1`, y apunta el proxy a `http://172.17.0.1:7788`:

```bash
nrv cloud open --address https://nirvana.tusitio.com --bind 172.17.0.1
```

La puerta solo acepta el propio servidor o una dirección privada suya. Una dirección pública se rechaza.

#### Sin dominio, con Tailscale Funnel

Instala [Tailscale](https://tailscale.com/download) en el servidor, entra en tu cuenta y ejecuta, como administrador:

```bash
tailscale funnel --bg 7788
```

Muestra una dirección que termina en `.ts.net`. Usa esa dirección en `nrv cloud open --address`. Es gratis, y Tailscale no puede leer lo que pasa.

#### Con ngrok

Sirve si ya usas ngrok. Necesitas un dominio fijo de tu cuenta y ngrok ejecutándose [como servicio](https://ngrok.com/docs/agent/config/v3), apuntado a `127.0.0.1:7788`. ngrok descifra el tráfico en sus servidores, así que puede leer briefings y resultados.

## Deja entrar a un agente

Cada agente entra con un comando. Este deja que Grok trabaje en el proyecto `tienda`:

```bash
nrv cloud add grok --project ~/proyectos/tienda
```

El comando muestra la **clave** una vez, y los pasos de ese agente ya con tu dirección. Guarda la clave como una contraseña. Si la pierdes, crea otra con `nrv cloud key grok`.

### Grok

1. En [grok.com](https://grok.com), abre **Configuración**, **Connect Apps**, y agrega un servidor MCP con el nombre **Nirvana**.
2. En **URL del servidor**, pega `https://nirvana.tusitio.com/mcp`.
3. En **Encabezados**, escribe `Authorization` en la clave y, en el valor, `Bearer`, un espacio y la clave que mostró el comando.
4. Haz clic en **Agregar MCP**.

En **Grok Bot**, agrega un conector personalizado del tipo **Remote HTTPS** con la misma dirección y el mismo encabezado.

### Muse

```bash
nrv cloud add muse --project ~/proyectos/tienda
```

1. En [muse.ai](https://muse.ai) o en la app, escribe: `Conecta el servidor MCP remoto https://nirvana.tusitio.com/mcp como un conector personalizado llamado Nirvana.`
2. Haz clic en **Conectar** en la tarjeta que aparece, y de nuevo en **Conectar** en la ventana que explica los conectores personalizados.
3. Se abre una página de tu puerta. Pega la clave de Muse y haz clic en **Conectar**.
4. Cuando Muse pregunte si puede compartir información con la dirección, elige permitir siempre el sitio. Permitido solo una vez, se detiene después del primer paso.

### ChatGPT, Claude y otros

- **ChatGPT**: `nrv cloud add chatgpt --project <carpeta>`. En ChatGPT, en **Plugins**, **+**, **Add custom MCP server**, pega la dirección, elige **OAuth** y pega la clave en la página que se abre.
- **Claude**: `nrv cloud add claude --project <carpeta>`. En Claude, en **Configuración**, **Conectores**, **Agregar conector personalizado**, pega la dirección, conecta y pega la clave en la página que se abre.
- **Otro agente** que acepte un servidor MCP remoto (Streamable HTTP): `nrv cloud add other --name <nombre> --project <carpeta>`. Envía la clave en el encabezado `Authorization: Bearer`, o en `x-api-key`.

### Pruébalo

Pide al agente, con tus palabras:

- "¿Qué squads tengo en Nirvana?"
- "Pídele a Nirvana que escriba la página de lanzamiento de la colección de verano."
- "¿Cómo va ese trabajo?" y, después, "Muéstrame el resultado."

## Qué pueden hacer los agentes

| Herramienta | Qué hace |
|---|---|
| `project_list` | Dice el nombre de los proyectos que le diste. Nunca la carpeta. |
| `library_list` | Lista las empresas y los squads que pueden hacer el trabajo. |
| `work_start` | Entrega un briefing a una empresa, a un squad o a quien Nirvana elija. |
| `work_status` | Sigue el trabajo y muestra una pregunta que te hace. |
| `work_answer` | Pasa tu respuesta a esa pregunta. |
| `work_result` | Da el resumen, lo que encontró el control de calidad y el texto de cada archivo. |
| `work_change` | Pide una corrección al mismo trabajo, en curso o ya entregado. |
| `work_cancel` | Detiene un trabajo. |
| `work_list` | Lista los trabajos que pidió **él**. |
| `inbox_read` | Da lo que pasó después de que pidió: un pedido que respondiste, un trabajo que terminó o que te pregunta algo. |

Un agente ve solo los trabajos que él mismo pidió, nunca los de otro agente ni los que empezaste tú.

Un archivo que no es texto, como un PDF o una imagen, viene como un **enlace** que se abre durante 30 minutos. Quien tenga el enlace descarga el archivo, así que no lo reenvíes.

Los agentes no crean programaciones por esta puerta. Para un trabajo que se repite, usa la tarea programada del propio agente, o `nrv schedule add` en el servidor.

### La bandeja de entrada

Lo que pasa después de que un agente pidió lo espera en su bandeja de entrada durante una semana: un pedido que permitiste, rechazaste o dejaste vencer, un trabajo que terminó y una pregunta que un trabajo te hace, con el id que recibe `work_answer`. `inbox_read` da cada aviso una vez. Mientras haya avisos esperando, cada respuesta de la puerta termina con una línea como "(You have 1 new notice from Nirvana: read it with inbox_read.)". La puerta mira los trabajos que pidieron sus agentes una vez por minuto, y sigue después de reiniciarse.

Nadie llama al agente: solo lee su bandeja de entrada mientras habla contigo o cuando corre una tarea suya. Para enterarte de un trabajo terminado mientras no estás, pide al agente una tarea programada, por ejemplo: "Cada 15 minutos, llama a inbox_read en mi servidor Nirvana y cuéntame lo que llegó."

Cada agente guarda hasta 200 avisos. Un aviso de un proyecto que le quitaste se descarta, y `nrv cloud remove` borra todos sus avisos. El registro muestra cada uno como `notice`.

## Define los límites de cada uno

Los límites valen en el servidor. Ningún agente puede cambiarlos.

| Lo que quieres | Comando |
|---|---|
| Otro límite de trabajos en 24 horas (el valor inicial es 20) | `nrv cloud set grok --daily 5` |
| Un tope de costo por trabajo, en dólares, en los programas de IA que aceptan uno, como Claude Code | `nrv cloud set grok --budget 3` |
| Decir que sí a cada trabajo antes de que empiece | `nrv cloud set grok --ask` |
| Cambiar los proyectos (la lista nueva sustituye a la anterior) | `nrv cloud set grok --project ~/proyectos/tienda --project ~/proyectos/blog` |
| Lo que puede hacer además de mirar: empezar trabajo, pedir cambios, parar trabajo, pasar tus respuestas (todo, por defecto) | `nrv cloud set grok --can start,answer` |
| Solo mirar sus proyectos, la biblioteca y los trabajos que pidió | `nrv cloud set grok --can none` |
| Todo de nuevo | `nrv cloud set grok --can all` |
| En uno de sus proyectos, menos (o más) que en los otros | `nrv cloud set grok --in shop --can start` |
| Ese proyecto igual que los otros de nuevo | `nrv cloud set grok --in shop --can default` |
| Otro límite de llamadas por minuto (por defecto 120) | `nrv cloud set grok --rate 60` |
| Sin límite de llamadas por minuto | `nrv cloud set grok --rate off` |

Una corrección a un trabajo ya entregado cuenta en el límite como un trabajo. Cada agente ejecuta como máximo tres al mismo tiempo. Un proyecto que vuelve en una nueva lista de `--project` conserva lo que le diste con `--in`. Pasadas sus llamadas por minuto, el agente oye que debe esperar y cuánto, y el registro lo anota una vez por minuto.

Con `--ask`, un pedido te espera hasta 24 horas. Ves el briefing completo y decides en el servidor:

```bash
nrv cloud pending
nrv cloud approve <id>
nrv cloud refuse <id>
```

> Sin `--ask`, el trabajo empieza enseguida: tu permiso fue dar la clave y elegir los proyectos y el límite. Para datos sensibles, o un agente que estás probando, empieza con `--ask` y un límite bajo.

## Sigue lo que hacen y corta el acceso

| Lo que quieres | Comando |
|---|---|
| Ver la dirección, los agentes y los límites | `nrv cloud status` |
| Ver lo que hizo cada agente, rechazos incluidos | `nrv cloud log` |
| Guardar el registro entero en CSV, para una hoja de cálculo, o en JSON Lines (por el nombre del archivo) | `nrv cloud log --export ~/cloud-log.csv` |
| Solo las llamadas de un agente, en pantalla o en el archivo | `nrv cloud log --agent grok --export ~/grok.jsonl` |
| Cortar a un agente ahora | `nrv cloud remove grok` |
| Cambiar una clave que se filtró | `nrv cloud key grok` |
| Cerrar la puerta para todos | `nrv cloud close` |

El archivo se escribe solo para ti y nunca encima de uno que ya existe. En el CSV, una celda que una hoja de cálculo ejecutaría como fórmula empieza con un apóstrofo, así que abrirlo no ejecuta nada.

Cortar a un agente o cambiar su clave vale desde el pedido siguiente y termina también las sesiones iniciadas en la página. Cortarlo borra también lo que esperaba en su bandeja de entrada. Un trabajo que ya estaba en curso continúa: el comando muestra cómo detenerlo. Después de `close`, `nrv cloud open` abre de nuevo con los mismos agentes y las mismas claves.

## Qué te protege

- **Nadie entra sin clave.** Cada clave tiene 256 bits al azar y se muestra una vez. En el disco queda solo su resumen, del que no se puede obtener la clave.
- **Una clave sirve para un agente.** La clave de Muse no inicia sesión en Grok, y una sesión vuelve solo a los sitios del propio agente.
- **La sesión dura poco.** El acceso vale una hora y se renueva solo. Una renovación copiada y usada dos veces termina la sesión.
- **La puerta no está en internet.** Escucha dentro del servidor. Quien recibe a internet es tu proxy, con el certificado.
- **Solo los proyectos elegidos.** El agente llama a cada uno por su nombre. Una ruta de carpeta se rechaza.
- **Las aprobaciones no pasan por el agente.** Cuando un trabajo pide permiso para gastar, enviar o publicar, solo tú lo das, en el servidor. El agente recibe el comando para mostrártelo.
- **Los trabajos no se vuelven administradores.** Lo que la puerta inicia en Linux no gana privilegios con `sudo`.
- **Los secretos del servidor quedan fuera.** El trabajo recibe solo las variables que el programa de IA necesita, y las contraseñas conocidas se ocultan en las respuestas.

### Lo que la puerta no hace

Esto depende de ti:

- **El trabajo alcanza lo que alcanza el usuario de Linux.** La puerta limita en qué proyecto empieza, y no levanta un muro alrededor de la carpeta. Un trabajo puede leer lo que ese usuario lee. De ahí el usuario propio, sin `sudo` y sin archivos de otros sistemas.
- **El agente lee textos de terceros.** Una página o un correo puede intentar convencerlo de pedir un trabajo dañino. El límite diario, el tope de costo, `--ask` y `--can` contienen el daño.
- **El fabricante del agente ve la conversación.** El briefing y el resultado pasan por su nube.

## Cuando algo no funciona

- **`nrv cloud check` dice que la dirección no responde**
  Comprueba que el registro A apunta a la VPS y que los puertos 80 y 443 están abiertos en el firewall de la VPS y en el panel de tu proveedor. Un registro nuevo puede tardar unos minutos.
- **La dirección responde, pero no es esta puerta**
  Otro sitio atiende en ese nombre. El proxy debe enviar todo lo de ese nombre a `127.0.0.1:7788`.
- **La puerta no está en marcha**
  Ejecuta `nrv cloud open` de nuevo y mira `~/.nirvana/cloud/service.log`.
- **systemd has no session for…**
  El usuario aún no tiene servicios propios. Como administrador, ejecuta una vez `loginctl enable-linger nirvana` e inténtalo de nuevo.
- **Otro programa usa el puerto 7788**
  Elige otro: `nrv cloud open --port 7789`, y cambia el número en el proxy.
- **El agente dice que no está autorizado (401)**
  La clave es incorrecta o se cambió. En Grok, el valor del encabezado debe empezar con `Bearer` y un espacio. Si hace falta, crea una nueva con `nrv cloud key`.
- **La página dice que la clave no es de este agente**
  Cada agente tiene la suya. Comprueba que pegaste la del agente correcto.
- **El agente dice que llegó al límite**
  Es el límite de 24 horas. Auméntalo con `nrv cloud set <agente> --daily <número>`.
- **El trabajo se detuvo antes de empezar**
  Por lo general, el programa de IA no tiene la sesión iniciada en el servidor. Ejecuta `nrv doctor` como el usuario de la puerta.
- **Muse se detiene después del primer paso**
  En **Configuración**, **Permisos**, **Sitios**, deja la dirección como siempre permitida.

## Actualiza y quita

`nrv update` actualiza Nirvana-OS. La puerta nota la versión nueva y se reinicia sola en un minuto como máximo, cuando no está respondiendo a nadie. Los trabajos en curso continúan.

`nrv uninstall --engine` cierra la puerta antes de quitar Nirvana-OS. Las claves y el historial quedan en `~/.nirvana/cloud`: borra la carpeta para no dejar nada.
