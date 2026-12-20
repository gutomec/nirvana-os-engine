// page.ts — the one page of the cloud door: where the person pastes an agent's
// key to sign it in. In the browser's language (en, pt, es). No script, nothing
// from another address, and it cannot be shown inside another page.
import { AGENT_CALLBACKS, AGENT_SITES, type Asked } from "./signin.ts";
import { KIND_NAMES } from "./store.ts";

const WORDS = {
  en: {
    lang: "en", title: "Connect to your Nirvana-OS", here: "an app on this computer", key: "The key of this agent",
    intro: (who: string) => `${who} wants to start work in your Nirvana-OS and read what it delivers, in the projects you gave this agent.`,
    where: "The key is the one the server showed with “nrv cloud add”. Paste it only if you started this connection yourself.",
    back: (host: string) => `Then you go back to ${host}.`, connect: "Connect", cancel: "Cancel",
    wrong: "This is not the key of this agent. Check it, or make a new one on the server with “nrv cloud key”.",
    slow: "Too many wrong keys. Wait ten minutes and try again.",
  },
  pt: {
    lang: "pt-BR", title: "Conectar ao seu Nirvana-OS", here: "um app deste computador", key: "A chave deste agente",
    intro: (who: string) => `${who} quer começar trabalhos no seu Nirvana-OS e ler o que eles entregam, nos projetos que você deu a este agente.`,
    where: "A chave é a que o servidor mostrou com “nrv cloud add”. Cole só se foi você quem começou esta conexão.",
    back: (host: string) => `Depois você volta para ${host}.`, connect: "Conectar", cancel: "Cancelar",
    wrong: "Esta não é a chave deste agente. Confira, ou crie uma nova no servidor com “nrv cloud key”.",
    slow: "Chaves erradas demais. Espere dez minutos e tente de novo.",
  },
  es: {
    lang: "es", title: "Conectar con tu Nirvana-OS", here: "una app de este computador", key: "La clave de este agente",
    intro: (who: string) => `${who} quiere empezar trabajos en tu Nirvana-OS y leer lo que entregan, en los proyectos que diste a este agente.`,
    where: "La clave es la que mostró el servidor con “nrv cloud add”. Pégala solo si tú empezaste esta conexión.",
    back: (host: string) => `Después vuelves a ${host}.`, connect: "Conectar", cancel: "Cancelar",
    wrong: "Esta no es la clave de este agente. Revísala, o crea una nueva en el servidor con “nrv cloud key”.",
    slow: "Demasiadas claves incorrectas. Espera diez minutos e inténtalo de nuevo.",
  },
};

const wordsFor = (accept: string | null) => {
  for (const part of (accept ?? "").toLowerCase().split(",")) {
    const lang = part.trim().slice(0, 2);
    if (lang === "pt" || lang === "es" || lang === "en") return WORDS[lang];
  }
  return WORDS.en;
};

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** Where the form may lead: this page, and back to the agents' own sites. */
const FORM_ACTION = ["'self'", ...Object.values(AGENT_SITES).flat().flatMap(site => [`https://${site}`, `https://*.${site}`]), ...Object.values(AGENT_CALLBACKS).flat(), "http://localhost:*", "http://127.0.0.1:*"].join(" ");

const KEPT = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];

export function signInPage(query: URLSearchParams, accept: string | null, shown: { asked: Asked; problem?: "wrong" | "slow" } | { refusal: string }, status: number): Response {
  const words = wordsFor(accept);
  let body: string;
  if ("refusal" in shown) body = `<p class="problem" role="alert">${escape(shown.refusal)}</p>`;
  else {
    const { asked, problem } = shown;
    const host = new URL(asked.redirect).host;
    const who = asked.kinds === "here" ? (asked.name || words.here) : asked.kinds.map(kind => KIND_NAMES[kind]).join(" / ");
    body = `<p>${escape(words.intro(who))}</p>
<form method="post" action="/oauth/authorize">${KEPT.filter(name => query.has(name)).map(name => `<input type="hidden" name="${name}" value="${escape(query.get(name)!)}">`).join("")}
<label for="key">${escape(words.key)}</label>
<input id="key" name="key" type="password" autocomplete="off" spellcheck="false" autofocus required placeholder="nrvc_…">
${problem ? `<p class="problem" role="alert">${escape(words[problem])}</p>` : ""}
<div class="row"><button name="decision" value="allow">${escape(words.connect)}</button><button name="decision" value="cancel" class="quiet" formnovalidate>${escape(words.cancel)}</button></div>
<p class="note">${escape(words.where)} ${escape(words.back(host))}</p></form>`;
  }
  const html = `<!DOCTYPE html><html lang="${words.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Nirvana-OS</title><style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0d10;color:#e9e9ee;font:16px/1.5 system-ui,sans-serif}
main{box-sizing:border-box;width:min(440px,calc(100vw - 32px));padding:28px;border-radius:14px;background:#15171c;border:1px solid #2a2d35}
h1{margin:0 0 12px;font-size:20px}p{margin:0 0 14px;color:#b9bbc6}label{display:block;margin:0 0 6px;font-size:14px;color:#b9bbc6}
input[type=password]{box-sizing:border-box;width:100%;padding:11px 12px;border:1px solid #3a3e49;border-radius:9px;background:#0c0d10;color:#e9e9ee;font:14px ui-monospace,monospace}
input:focus-visible,button:focus-visible{outline:2px solid #9aa8ff;outline-offset:2px}.row{display:flex;gap:10px;margin:16px 0}
button{flex:1;padding:11px;border:0;border-radius:9px;background:#9aa8ff;color:#0c0d10;font:600 15px system-ui,sans-serif;cursor:pointer}button.quiet{background:#262a33;color:#e9e9ee}
.problem{color:#ffb4a3}.note{font-size:13.5px;color:#9a9daa;margin:0}
</style></head><body><main><h1>${escape(words.title)}</h1>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action ${FORM_ACTION}`,
    },
  });
}
