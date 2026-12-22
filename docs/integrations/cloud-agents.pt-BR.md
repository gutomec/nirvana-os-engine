# Agentes da nuvem no seu servidor

[English](cloud-agents.md) · Português · [Español](cloud-agents.es.md)

O Muse, o Grok, o ChatGPT e o Claude podem entregar trabalho direto ao Nirvana-OS da sua VPS. Você pede no celular, o trabalho roda no servidor e o resultado volta na conversa. O Nirvana Desktop e o seu computador podem estar desligados.

Quem faz isso é um comando do Nirvana-OS no servidor, o `nrv cloud`. Ele abre uma **porta**: um endereço HTTPS seu, em que cada agente entra com a própria chave, só nos projetos que você escolher. A porta existe a partir do Nirvana-OS 0.19.47.

## Escolha o caminho certo

| Onde o trabalho deve rodar | O que usar |
|---|---|
| No seu computador | Nirvana nos agentes da nuvem, no Nirvana Desktop |
| No servidor, pedido pelo Muse, pelo Grok, pelo ChatGPT ou pelo Claude | Esta página: `nrv cloud` |
| No servidor, pedido por você no Nirvana Desktop | Seus servidores, por SSH, sem abrir nada para a internet |
| No servidor, pedido por um agente que já roda nele (Hermes Agent, OpenClaw) | `nrv hosts add hermes` ou `nrv hosts add openclaw`, no servidor |

## O que você precisa

- Uma VPS com Linux e o Nirvana-OS 0.19.47 ou mais novo. Para conferir, rode `nrv --version`. Para atualizar, `nrv update`.
- Pelo menos um programa de IA instalado e com login feito **no servidor**, como o Claude Code ou o Codex. É ele que faz o trabalho.
- Um endereço HTTPS que chegue ao servidor. Um subdomínio seu é o melhor; sem domínio, o Tailscale Funnel dá um de graça.

> **Use um usuário só para isso.** Cada trabalho roda com as permissões do usuário do Linux em que o Nirvana-OS está. Se esse usuário é o `root`, o trabalho pode mexer no servidor inteiro, e por isso o `nrv cloud` não abre como `root`. Crie um usuário comum, sem `sudo`, com o Nirvana-OS, os programas de IA e os projetos dele.

### Crie o usuário

Entre no servidor como administrador e rode:

```bash
adduser nirvana
loginctl enable-linger nirvana
su - nirvana
```

A segunda linha mantém a porta aberta mesmo sem ninguém conectado. Já como `nirvana`, instale o Nirvana-OS e entre no seu programa de IA:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
exec bash -l
nrv doctor
```

Se a sua biblioteca está no `root`, copie para o novo usuário, como administrador:

```bash
cp -r /root/squads /root/businesses /home/nirvana/
chown -R nirvana: /home/nirvana/squads /home/nirvana/businesses
su - nirvana -c '~/.local/bin/nrv index'
```

## Abra a porta

1. **Crie o projeto** em que os agentes vão trabalhar, se ainda não tem um:

   ```bash
   mkdir -p ~/projetos/loja && cd ~/projetos/loja && nrv init .
   ```

2. **Abra a porta** com o seu endereço. Troque `nirvana.seusite.com` pelo seu:

   ```bash
   nrv cloud open --address https://nirvana.seusite.com
   ```

   A porta passa a rodar como um serviço do usuário e volta sozinha quando o servidor reinicia. Ela escuta só dentro do servidor, em `127.0.0.1:7788`. Na primeira vez o comando avisa que o endereço ainda não responde e mostra o que falta: o próximo passo.

3. **Faça o endereço chegar até ela**, por um dos [três caminhos abaixo](#o-endereço-https).

4. **Confira**:

   ```bash
   nrv cloud check
   ```

   Ele sai para a internet, volta pelo seu endereço, confirma que quem respondeu foi esta porta e que, sem chave, ninguém entra.

### O endereço HTTPS

#### Com um domínio seu (recomendado)

1. No painel do seu domínio, crie um registro do tipo **A** com o nome `nirvana` e o IP da VPS.
2. Instale o [Caddy](https://caddyserver.com/docs/install), que cuida do certificado sozinho. No Ubuntu e no Debian: `sudo apt install caddy`.
3. No arquivo `/etc/caddy/Caddyfile`, escreva:

   ```
   nirvana.seusite.com {
       reverse_proxy 127.0.0.1:7788
   }
   ```

4. Rode `sudo systemctl reload caddy`. As portas 80 e 443 da VPS precisam estar abertas. A 7788 fica fechada.

Se você já usa o **nginx**, com o certificado pronto, ponha isto no site daquele nome:

```nginx
location / {
    proxy_pass http://127.0.0.1:7788;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
}
```

Se o seu proxy roda em um contêiner (Traefik, Coolify, EasyPanel, Nginx Proxy Manager), ele não enxerga o `127.0.0.1` do servidor. Faça a porta escutar no endereço interno do Docker, em geral `172.17.0.1`, e aponte o proxy para `http://172.17.0.1:7788`:

```bash
nrv cloud open --address https://nirvana.seusite.com --bind 172.17.0.1
```

A porta só aceita o próprio servidor ou um endereço privado dele. Um endereço público é recusado.

#### Sem domínio, com o Tailscale Funnel

Instale o [Tailscale](https://tailscale.com/download) no servidor, entre na sua conta e rode, como administrador:

```bash
tailscale funnel --bg 7788
```

Ele mostra um endereço que termina em `.ts.net`. Use esse endereço em `nrv cloud open --address`. É grátis, e o Tailscale não consegue ler o que passa.

#### Com o ngrok

Serve se você já usa o ngrok. Precisa de um domínio fixo da sua conta e do ngrok rodando [como serviço](https://ngrok.com/docs/agent/config/v3), apontado para `127.0.0.1:7788`. O ngrok decifra o tráfego nos servidores dele, então consegue ler briefings e resultados.

## Deixe um agente entrar

Cada agente entra com um comando. Este deixa o Grok trabalhar no projeto `loja`:

```bash
nrv cloud add grok --project ~/projetos/loja
```

O comando mostra a **chave** uma vez, e os passos daquele agente já com o seu endereço. Guarde a chave como uma senha. Se perder, crie outra com `nrv cloud key grok`.

### Grok

1. No [grok.com](https://grok.com), abra **Configurações**, **Connect Apps**, e adicione um servidor MCP com o nome **Nirvana**.
2. Em **URL do servidor**, cole `https://nirvana.seusite.com/mcp`.
3. Em **Cabeçalhos**, escreva `Authorization` na chave e, no valor, `Bearer`, um espaço e a chave que o comando mostrou.
4. Clique em **Adicionar MCP**.

No **Grok Bot**, adicione um conector personalizado do tipo **Remote HTTPS** com o mesmo endereço e o mesmo cabeçalho.

### Muse

```bash
nrv cloud add muse --project ~/projetos/loja
```

1. No [muse.ai](https://muse.ai) ou no app, escreva: `Conecte o servidor MCP remoto https://nirvana.seusite.com/mcp como um conector personalizado chamado Nirvana.`
2. Clique em **Conectar** no cartão que aparece, e de novo em **Conectar** na janela que explica os conectores personalizados.
3. Abre uma página da sua porta. Cole a chave do Muse e clique em **Conectar**.
4. Quando o Muse perguntar se pode compartilhar informações com o endereço, escolha **Sempre permitir este site**. Com **Permitir uma vez**, ele para depois do primeiro passo.

### ChatGPT, Claude e outros

- **ChatGPT**: `nrv cloud add chatgpt --project <pasta>`. No ChatGPT, em **Plugins**, **+**, **Add custom MCP server**, cole o endereço, escolha **OAuth** e cole a chave na página que abre.
- **Claude**: `nrv cloud add claude --project <pasta>`. No Claude, em **Configurações**, **Conectores**, **Adicionar conector personalizado**, cole o endereço, conecte e cole a chave na página que abre.
- **Outro agente** que aceite um servidor MCP remoto (Streamable HTTP): `nrv cloud add other --name <nome> --project <pasta>`. Ele envia a chave no cabeçalho `Authorization: Bearer`, ou em `x-api-key`.

### Experimente

Peça ao agente, com as suas palavras:

- "Quais squads eu tenho no Nirvana?"
- "Peça ao Nirvana para escrever a página de lançamento da coleção de verão."
- "Como está aquele trabalho?" e, depois, "Me mostre o resultado."

## O que os agentes podem fazer

| Ferramenta | O que faz |
|---|---|
| `project_list` | Diz o nome dos projetos que você deu a ele. Nunca a pasta. |
| `library_list` | Lista as empresas e os squads que podem fazer o trabalho. |
| `work_start` | Entrega um briefing a uma empresa, a um squad ou a quem o Nirvana escolher. |
| `work_status` | Acompanha o trabalho e mostra uma pergunta que ele faz a você. |
| `work_answer` | Passa a sua resposta a essa pergunta. |
| `work_result` | Dá o resumo, o que o controle de qualidade encontrou e o texto de cada arquivo. |
| `work_change` | Pede uma correção ao mesmo trabalho, rodando ou já entregue. |
| `work_cancel` | Para um trabalho. |
| `work_list` | Lista os trabalhos que **ele** pediu. |
| `inbox_read` | Dá o que aconteceu depois que ele pediu: um pedido que você respondeu, um trabalho que terminou ou que pergunta algo a você. |

Um agente vê só os trabalhos que ele mesmo pediu, nunca os de outro agente nem os que você começou.

Um arquivo que não é texto, como um PDF ou uma imagem, vem como um **link** que abre por 30 minutos. Quem tiver o link baixa o arquivo, então não o encaminhe.

Os agentes não criam agendamentos por esta porta. Para um trabalho que se repete, use a tarefa agendada do próprio agente, ou `nrv schedule add` no servidor.

### A caixa de entrada

O que acontece depois que um agente pediu espera por ele na caixa de entrada por uma semana: um pedido que você permitiu, recusou ou deixou vencer, um trabalho que terminou e uma pergunta que um trabalho faz a você, com o id que o `work_answer` recebe. O `inbox_read` dá cada aviso uma vez. Enquanto houver avisos esperando, toda resposta da porta termina com uma linha como "(You have 1 new notice from Nirvana: read it with inbox_read.)". A porta olha os trabalhos que os agentes pediram uma vez por minuto, e continua depois de reiniciar.

Ninguém chama o agente: ele só lê a caixa de entrada enquanto conversa com você ou quando roda uma tarefa dele. Para saber de um trabalho terminado enquanto você está fora, peça ao agente uma tarefa agendada, por exemplo: "A cada 15 minutos, chame o inbox_read no meu servidor Nirvana e me conte o que chegou."

Cada agente guarda até 200 avisos. Um aviso de um projeto que você tirou dele é descartado, e o `nrv cloud remove` apaga todos os avisos dele. O registro mostra cada um como `notice`.

## Defina os limites de cada um

Os limites valem no servidor. Nenhum agente consegue mudá-los.

| O que você quer | Comando |
|---|---|
| Outro limite de trabalhos em 24 horas (o padrão é 20) | `nrv cloud set grok --daily 5` |
| Um teto de custo por trabalho, em dólares, nos programas de IA que aceitam um, como o Claude Code | `nrv cloud set grok --budget 3` |
| Dizer sim a cada trabalho antes de ele começar | `nrv cloud set grok --ask` |
| Trocar os projetos (a lista nova substitui a antiga) | `nrv cloud set grok --project ~/projetos/loja --project ~/projetos/blog` |
| O que ele pode fazer além de olhar: começar trabalho, pedir mudanças, parar trabalho, passar as suas respostas (tudo, por padrão) | `nrv cloud set grok --can start,answer` |
| Só olhar os projetos dele, a biblioteca e os trabalhos que ele pediu | `nrv cloud set grok --can none` |
| Tudo de novo | `nrv cloud set grok --can all` |
| Num dos projetos dele, menos (ou mais) que nos outros | `nrv cloud set grok --in shop --can start` |
| Esse projeto igual aos outros de novo | `nrv cloud set grok --in shop --can default` |
| Outro limite de chamadas por minuto (o padrão é 120) | `nrv cloud set grok --rate 60` |
| Sem limite de chamadas por minuto | `nrv cloud set grok --rate off` |

Uma correção de um trabalho já entregue conta no limite como um trabalho. Cada agente roda no máximo três ao mesmo tempo. Um projeto que volta numa nova lista de `--project` mantém o que você definiu para ele com `--in`. Passando das chamadas por minuto, o agente ouve que deve esperar e por quanto tempo, e o registro anota isso uma vez por minuto.

Com `--ask`, um pedido espera você por até 24 horas. Você vê o briefing inteiro e decide no servidor:

```bash
nrv cloud pending
nrv cloud approve <id>
nrv cloud refuse <id>
```

> Sem `--ask`, o trabalho começa na hora: a sua permissão foi dar a chave, escolher os projetos e o limite. Para dados sensíveis ou para um agente que você está testando, comece com `--ask` e um limite baixo.

## Acompanhe e corte o acesso

| O que você quer | Comando |
|---|---|
| Ver o endereço, os agentes e os limites | `nrv cloud status` |
| Ver o que cada agente fez, recusas incluídas | `nrv cloud log` |
| Salvar o registro inteiro em CSV, para uma planilha, ou em JSON Lines (pelo nome do arquivo) | `nrv cloud log --export ~/cloud-log.csv` |
| Só as chamadas de um agente, na tela ou no arquivo | `nrv cloud log --agent grok --export ~/grok.jsonl` |
| Cortar um agente agora | `nrv cloud remove grok` |
| Trocar uma chave que vazou | `nrv cloud key grok` |
| Fechar a porta para todos | `nrv cloud close` |

O arquivo é gravado só para você e nunca por cima de um que já existe. No CSV, uma célula que uma planilha executaria como fórmula começa com um apóstrofo, então abrir o arquivo não executa nada.

Cortar um agente ou trocar a chave vale no pedido seguinte e encerra também os logins feitos na página. Cortar o agente apaga também o que esperava na caixa de entrada dele. Um trabalho que já estava rodando continua: o comando mostra como pará-lo. Depois de `close`, `nrv cloud open` abre de novo com os mesmos agentes e as mesmas chaves.

## O que protege você

- **Ninguém entra sem chave.** Cada chave tem 256 bits sorteados e é mostrada uma vez. No disco fica só o resumo dela, do qual não se chega à chave.
- **Uma chave serve para um agente.** A chave do Muse não faz login no Grok, e um login só volta para os sites do próprio agente.
- **O login dura pouco.** O acesso vale uma hora e se renova sozinho. Uma renovação copiada e usada duas vezes derruba o login.
- **A porta não fica na internet.** Ela escuta dentro do servidor. Quem recebe a internet é o seu proxy, com o certificado.
- **Só os projetos escolhidos.** O agente chama cada um pelo nome. Um caminho de pasta é recusado.
- **Aprovações não passam pelo agente.** Quando um trabalho pede autorização para gastar, enviar ou publicar, só você a dá, no servidor. O agente recebe o comando para lhe mostrar.
- **Os trabalhos não viram administradores.** O que a porta inicia no Linux não ganha privilégios com `sudo`.
- **Os segredos do servidor ficam de fora.** O trabalho recebe só as variáveis de que o programa de IA precisa, e senhas conhecidas são mascaradas nas respostas.

### O que a porta não faz

Isto depende de você:

- **O trabalho tem o alcance do usuário do Linux.** A porta limita em que projeto ele começa, e não constrói uma parede em volta da pasta. Um trabalho pode ler o que esse usuário lê. Por isso o usuário próprio, sem `sudo` e sem arquivos de outros sistemas.
- **O agente lê textos de terceiros.** Uma página ou um e-mail pode tentar convencê-lo a pedir um trabalho ruim. O limite diário, o teto de custo, o `--ask` e o `--can` seguram o estrago.
- **O fabricante do agente vê a conversa.** O briefing e o resultado passam pela nuvem dele.

## Quando algo não funciona

- **`nrv cloud check` diz que o endereço não responde**
  Confira se o registro A aponta para a VPS e se as portas 80 e 443 estão abertas no firewall da VPS e no painel de quem a hospeda. Um registro novo pode levar alguns minutos.
- **O endereço responde, mas não é esta porta**
  Outro site atende nesse nome. O proxy precisa mandar tudo desse nome para `127.0.0.1:7788`.
- **A porta não está rodando**
  Rode `nrv cloud open` de novo e veja `~/.nirvana/cloud/service.log`.
- **systemd has no session for…**
  O usuário ainda não tem serviços próprios. Como administrador, rode uma vez `loginctl enable-linger nirvana` e tente de novo.
- **Outro programa usa a porta 7788**
  Escolha outra: `nrv cloud open --port 7789`, e mude o número no proxy.
- **O agente diz que não foi autorizado (401)**
  A chave está errada ou foi trocada. No Grok, o valor do cabeçalho precisa começar com `Bearer` e um espaço. Se precisar, crie uma nova com `nrv cloud key`.
- **A página diz que a chave não é deste agente**
  Cada agente tem a sua. Confira se você colou a do agente certo.
- **O agente diz que chegou ao limite**
  É o limite de 24 horas. Aumente com `nrv cloud set <agente> --daily <número>`.
- **O trabalho parou antes de começar**
  Em geral, o programa de IA está sem login no servidor. Rode `nrv doctor` como o usuário da porta.
- **O Muse para depois do primeiro passo**
  Em **Configurações**, **Permissões**, **Sites**, deixe o endereço como sempre permitido.

## Atualize e remova

`nrv update` atualiza o Nirvana-OS. A porta percebe a versão nova e reinicia sozinha em até um minuto, quando não está respondendo a ninguém. Os trabalhos que estão rodando continuam.

`nrv uninstall --engine` fecha a porta antes de remover o Nirvana-OS. As chaves e o histórico ficam em `~/.nirvana/cloud`: apague a pasta para não deixar nada.
