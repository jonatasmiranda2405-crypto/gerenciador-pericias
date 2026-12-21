// Servidor de teste: PROJUDI simulado + Gerenciador de Perícia (index.html do repositório) + verificador de assinatura.
const https = require("https");
const fs = require("fs");
const path = require("path");
const D = __dirname;
const APP = path.join(__dirname, "..", "index.html");
const NUM = "5151870-23.2026.8.09.0051";
const COD = "Zrrxk42nj8DcwbqmZd"; // o PROJUDI diferencia maiúsculas de minúsculas
let extraLiberado = false; // simula um arquivo novo juntado depois
const djenPedidos = []; // consultas recebidas pelo DJEN simulado
let claudeUltimo = null; // último pedido recebido pela API do Claude simulada
const demoUsados = {}; // teste grátis da extensão: arquivos usados por e-mail

const ARQS = {
  "1001": { nome: "peticao_inicial.pdf", file: "peticao.pdf", mov: 1 },
  "1002": { nome: "quesitos.pdf.p7s", file: "quesitos.pdf.p7s", mov: 2 },
  "1003": { nome: "decisao_nomeacao.pdf", file: "nomeacao.pdf", mov: 3 },
  "1004": { nome: "laudo_complementar.pdf", file: "extra.pdf", mov: 4 },
};
const MOVS = [
  { n: 1, tipo: "Juntada -> Petição -> Inicial", data: "10/02/2026 09:12:00", arqs: ["1001"] },
  { n: 2, tipo: "Juntada -> Petição -> Quesitos", data: "26/08/2026 17:17:11", arqs: ["1002"] },
  { n: 3, tipo: "Decisão -> Nomeação de Perito", data: "13/10/2026 10:00:00", arqs: ["1003"] },
  { n: 4, tipo: "Juntada -> Laudo Complementar", data: "13/10/2026 15:00:00", arqs: ["1004"], extra: true },
];

// Processo grande (Id=88): PDF, HTML puro, HTML assinado (.p7s), uma movimentação com 40 arquivos que
// chegam em duas levas, uma movimentação lenta (11 s), um HTML que devolve a tela de login e um áudio.
const GRANDE = [
  { n: 1, tipo: "Juntada -> Petição -> Inicial", data: "10/02/2026 09:12:00", arqs: [["g1", "peticao_inicial.pdf"]] },
  { n: 2, tipo: "Decisão -> Recebimento", data: "11/02/2026 10:00:00", arqs: [["g2", "decisao.html"]] },
  { n: 3, tipo: "Despacho -> Mero Expediente", data: "12/02/2026 10:00:00", arqs: [["g3", "despacho.html.p7s"]] },
  { n: 4, tipo: "Juntada -> Documentos", data: "13/02/2026 10:00:00", arqs: Array.from({ length: 40 }, (_, i) => ["gm" + i, `documento_${String(i + 1).padStart(2, "0")}.pdf`]), levas: true },
  { n: 5, tipo: "Juntada -> Petição -> Quesitos", data: "14/02/2026 10:00:00", arqs: [["g5", "quesitos.pdf.p7s"]], lenta: true },
  { n: 6, tipo: "Decisão -> Saneamento", data: "15/02/2026 10:00:00", arqs: [["g6", "saneamento.html"]] },
  { n: 7, tipo: "Juntada -> Mídia", data: "16/02/2026 10:00:00", arqs: [["g7", "audiencia.mp3"]] },
];
const ARQ_GRANDE = {};
for (const m of GRANDE) for (const [id, nome] of m.arqs) ARQ_GRANDE[id] = nome;
const DECISAO = '<html><body><p>DECISÃO</p><p>Recebo a inicial. Cite-se a parte ré. Goiânia, 11 de fevereiro de 2026.</p></body></html>';
function despachoP7s() {
  const alvo = path.join(D, ".saida", "despacho.html.p7s");
  if (!fs.existsSync(alvo)) {
    const fonte = path.join(D, ".saida", "despacho.html");
    fs.writeFileSync(fonte, Buffer.from("<html><body><p>DESPACHO</p><p>Intime-se o perito para dizer se aceita o encargo.</p></body></html>", "latin1"));
    require("child_process").execSync(`openssl cms -sign -binary -nodetach -outform DER -in ${fonte} -signer ${CERT}/c.pem -inkey ${CERT}/k.pem -out ${alvo}`, { stdio: "ignore" });
  }
  return fs.readFileSync(alvo);
}

const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(/;\s*/).filter(Boolean).map((c) => c.split("=")));
const html = (res, corpo, extra = {}) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...extra }); res.end(`<!doctype html><meta charset="utf-8"><body>${corpo}</body>`); };
const redir = (res, to, extra = {}) => { res.writeHead(302, { Location: to, ...extra }); res.end(); };

function projudi(req, res, u) {
  const ck = cookies(req);
  const logado = ck.sess === "1";
  const pub = ck.pub === "1";
  const p = u.pathname;
  if (p === "/" ) {
    if (logado) return html(res, `<h1>PROJUDI</h1><p>Bem-vindo, perito.</p><a href="/LogOn?PaginaAtual=-200">Sair</a>`);
    return html(res, `<h1>PROJUDI</h1><form method="post" action="/LogOn?PaginaAtual=7">
      <label for="u">Usuário (CPF)</label><input id="u" name="Usuario">
      <label for="s">Senha</label><input id="s" name="Senha" type="password">
      <button type="submit">Entrar</button></form>`);
  }
  if (p === "/LogOn" && req.method === "POST") return redir(res, "/", { "Set-Cookie": "sess=1; Path=/; Secure; SameSite=Lax" });
  if (p === "/BuscaProcesso") {
    const tipo = u.searchParams.get("TipoConsultaProcesso") || "";
    if (req.method === "POST") {
      let corpo = ""; req.on("data", (c) => (corpo += c));
      req.on("end", () => {
        const f = new URLSearchParams(corpo);
        const t = f.get("TipoConsultaProcesso");
        if (t === "24" && !logado) return redir(res, "/");
        if (t === "23" && !f.get("cf-turnstile-response")) return html(res, `<p>Verificação de segurança não realizada.</p>` + formCodigo("", ""));
        const num = (f.get("ProcessoNumero") || f.get("numeroProcesso") || "").trim();
        const curto = NUM.slice(0, 10); // 5151870-23
        const okNum = t === "23" ? num === curto : num.replace(/\D/g, "") === NUM.replace(/\D/g, "");
        const ok = okNum && (t === "24" || f.get("CodigoAcesso") === COD);
        if (!ok) return html(res, `<p>Processo não encontrado.</p>` + (t === "23" ? formCodigo("", "") : formBusca(t)));
        html(res, `<table><tr><td><a href="/Processo?Id=77">${NUM}</a></td><td>Procedimento Comum Cível</td></tr></table>`,
          t === "23" ? { "Set-Cookie": "pub=1; Path=/; Secure; SameSite=Lax" } : {});
      });
      return;
    }
    if (tipo === "24" && !logado) return redir(res, "/");
    // verificação de página inteira do Cloudflare na primeira visita
    if (ck.cf !== "1") return html(res, `<title>Just a moment...</title><div id="challenge-form"><p>Verifying you are human.</p>
      <button id="cf-ok" onclick="document.cookie='cf=1; path=/; Secure'; location.reload()">Verificar</button></div>`);
    if (tipo === "23") return html(res, formCodigo(u.searchParams.get("NumeroProcesso") || "", u.searchParams.get("CodigoAcesso") || ""));
    return html(res, formBusca(tipo));
  }
  if (p === "/Processo" && u.searchParams.get("Id") === "88") {
    if (!logado && !pub) return redir(res, "/");
    const NUM2 = "5000088-11.2026.8.09.0051";
    const linhas = GRANDE.map((m) => `
      <tr><td>${m.n}</td><td>${m.tipo}<br>${m.data} SERVIDOR</td>
      <td><a href="javascript:void(0)" onclick="carregar(${m.n})"><img id="MostrarArquivos_${m.n}" alt="arquivos" width="10" height="10" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></td></tr>
      <tr id="arqs_${m.n}"><td colspan="3"></td></tr>`).join("");
    return html(res, `<h2>Processo ${NUM2}</h2><table id="movs">${linhas}</table>
      <script>
        const M = ${JSON.stringify(Object.fromEntries(GRANDE.map((m) => [m.n, { arqs: m.arqs, levas: !!m.levas, lenta: !!m.lenta }])))};
        const li = ([id,nome]) => '<li><span nome_arquivo="'+nome+'"></span><a href="/Arquivo?Id_MovimentacaoArquivo='+id+'&hash=x">'+nome+'</a></li>';
        function carregar(n){
          const td = document.querySelector('#arqs_'+n+' td'), m = M[n];
          if (td.innerHTML) { td.innerHTML = ''; return; }          // o PROJUDI fecha a lista no segundo clique
          setTimeout(() => {
            if (!m.levas) { td.innerHTML = '<ul class="lista_arquivos">' + m.arqs.map(li).join('') + '</ul>'; return; }
            td.innerHTML = '<ul class="lista_arquivos">' + m.arqs.slice(0, 15).map(li).join('') + '</ul>';
            setTimeout(() => td.querySelector('ul').insertAdjacentHTML('beforeend', m.arqs.slice(15).map(li).join('')), 900);
          }, m.lenta ? 11000 : 200);
        }
      </script>`);
  }
  if (p === "/Arquivo" && ARQ_GRANDE[u.searchParams.get("Id_MovimentacaoArquivo")]) {
    if (!logado && !pub) return html(res, "<p>Sessão expirada</p>");
    const id = u.searchParams.get("Id_MovimentacaoArquivo");
    const nome = ARQ_GRANDE[id];
    if (id === "g2") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(DECISAO); }
    if (id === "g3") { res.writeHead(200, { "Content-Type": "application/pkcs7-signature" }); return res.end(despachoP7s()); }
    if (id === "g6") return html(res, `<form action="/LogOn?PaginaAtual=7"><input type="password" name="Senha"></form>`); // sessão caiu
    if (id === "g7") { res.writeHead(200, { "Content-Type": "audio/mpeg" }); return res.end(Buffer.from("ID3 audio de teste")); }
    res.writeHead(200, { "Content-Type": nome.endsWith(".p7s") ? "application/pkcs7-signature" : "application/pdf" });
    return res.end(fs.readFileSync(path.join(D, nome.endsWith(".p7s") ? "quesitos.pdf.p7s" : "peticao.pdf")));
  }
  if (p === "/Processo") {
    if (!logado && !pub) return redir(res, "/");
    const linhas = MOVS.filter((m) => !m.extra || extraLiberado).map((m) => `
      <tr><td>${m.n}</td><td>${m.tipo}<br>${m.data} SERVIDOR</td>
      <td><a href="javascript:void(0)" onclick="carregar(${m.n})"><img id="MostrarArquivos_${m.n}" alt="arquivos" width="10" height="10" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></a></td></tr>
      <tr id="arqs_${m.n}"><td colspan="3"></td></tr>`).join("");
    return html(res, `<h2>Processo ${NUM}</h2>
      <table><tr><td>Classe</td><td>Procedimento Comum Cível</td></tr>
      <tr><td>Serventia</td><td>5ª Vara Cível de Goiânia</td></tr>
      <tr><td>Polo Ativo</td><td>Maria Teste</td></tr><tr><td>Polo Passivo</td><td>Banco Exemplo S.A.</td></tr></table>
      <table id="movs">${linhas}</table>
      <script>
        const ARQ = ${JSON.stringify(Object.fromEntries(MOVS.map((m) => [m.n, m.arqs.map((a) => [a, ARQS[a].nome])])))};
        function carregar(n){ setTimeout(() => {
          document.querySelector('#arqs_'+n+' td').innerHTML = '<ul class="lista_arquivos">' +
            ARQ[n].map(([id,nome]) => '<li><span nome_arquivo="'+nome+'"></span><a href="/Arquivo?Id_MovimentacaoArquivo='+id+'&hash=x">'+nome+'</a></li>').join('') + '</ul>';
        }, 250); }
      </script>`);
  }
  if (p === "/Arquivo") {
    if (!logado && !pub) return html(res, "<p>Sessão expirada</p>");
    const a = ARQS[u.searchParams.get("Id_MovimentacaoArquivo")];
    if (!a) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": a.file.endsWith(".p7s") ? "application/pkcs7-signature" : "application/pdf" });
    return res.end(fs.readFileSync(path.join(D, a.file)));
  }
  res.writeHead(404); res.end("404");
}
function formCodigo(numero, codigo) {
  const esc = (v) => String(v).replace(/"/g, "&quot;");
  return `<title>Busca Publica de Processo</title><div class="area"><h2>» Consulta de Processos por Código de Acesso</h2></div>
    <form action="/BuscaProcesso" method="post" name="Formulario" id="Formulario">
      <input id="PaginaAtual" name="PaginaAtual" type="hidden" value="-1">
      <input id="TipoConsultaProcesso" name="TipoConsultaProcesso" type="hidden" value="23">
      <input class="formEdicaoInput" name="ProcessoNumero" id="ProcessoNumero" placeholder="*Número do Processo" type="text" maxlength="18" value="${esc(numero)}">
      <label for="ProcessoNumero">*Número do Processo</label>
      <input class="formEdicaoInput" name="CodigoAcesso" id="CodigoAcesso" placeholder="*Código de Acesso" type="text" maxlength="40" value="${esc(codigo)}">
      <label for="CodigoAcesso">*Código de Acesso</label>
      <div id="widget-container"><label><input type="checkbox" id="cf-humano" onclick="document.getElementById('cfr').value=this.checked?'token-ok':''"> Confirme que é humano</label>
        <input type="hidden" name="cf-turnstile-response" id="cfr" value=""></div>
      <input id="g-recaptcha-response" type="hidden" name="g-recaptcha-response" value="">
      <input id="formLocalizarBotao" class="formLocalizarBotao" type="submit" name="Localizar" value="Consultar" onclick="document.getElementById('PaginaAtual').value='2'">
      <input id="formLocalizarBotao" class="formLocalizarBotao" type="submit" name="Limpar" value="Limpar">
    </form>
    <input type="text" style="display:none"><input type="password" style="display:none">
    <div id="divLerSenha" style="display:none"><input type="password" id="senhaCertificado"></div>`;
}
function formBusca(tipo) {
  return `<form method="post" action="/BuscaProcesso">
    <input type="hidden" name="PaginaAtual" value="2"><input type="hidden" name="TipoConsultaProcesso" value="${tipo}">
    <table><tr><td>Número do Processo</td><td><input name="numeroProcesso" id="numeroProcesso"></td></tr>
    ${tipo === "23" ? `<tr><td>Código de Acesso</td><td><input name="CodigoAcesso" id="CodigoAcesso"></td></tr>` : ""}
    </table><input id="formLocalizarBotao" type="submit" name="Localizar" value="Consultar"></form>`;
}

const CERT = path.join(D, ".saida", "cert");
if (!fs.existsSync(CERT + "/k.pem")) {
  fs.mkdirSync(CERT, { recursive: true });
  require("child_process").execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${CERT}/k.pem -out ${CERT}/c.pem -days 2 -subj /CN=teste`, { stdio: "ignore" });
}
https.createServer({ key: fs.readFileSync(CERT + "/k.pem"), cert: fs.readFileSync(CERT + "/c.pem") }, (req, res) => {
  const u = new URL(req.url, "https://" + req.headers.host);
  const host = (req.headers.host || "").split(":")[0];
  if (u.pathname === "/__liberar_extra") { extraLiberado = true; res.end("ok"); return; }
  if (u.pathname === "/__reiniciar") { extraLiberado = false; res.end("ok"); return; }
  if (host === "projudi.tjgo.jus.br") return projudi(req, res, u);
  if (host === "jonatasmiranda2405-crypto.github.io") {
    // Os testes rodam no modo local (sem Firebase), como antes, quando o SDK vinha da gstatic e não carregava aqui.
    if (u.pathname.startsWith("/gerenciador-pericias/vendor/firebase-")) { res.writeHead(404); return res.end(); }
    const estatico = u.pathname.match(/^\/gerenciador-pericias\/(vendor|icones|apresentacao)\/(.+)$/) || u.pathname.match(/^\/gerenciador-pericias\/()(site\.webmanifest|favicon\.ico|sw\.js|excluir-conta\.html)$/);
    if (estatico) {
      const base = path.join(__dirname, "..", estatico[1]);
      const arq = path.normalize(path.join(base, decodeURIComponent(estatico[2])));
      const tipos = { ".js": "application/javascript", ".mjs": "application/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".txt": "text/plain", ".md": "text/plain" };
      if (arq.startsWith(base + path.sep) && fs.existsSync(arq) && fs.statSync(arq).isFile()) { res.writeHead(200, { "Content-Type": tipos[path.extname(arq)] || "application/octet-stream" }); return res.end(fs.readFileSync(arq)); }
      res.writeHead(404); return res.end();
    }
    if (u.pathname.startsWith("/gerenciador-pericias/novo/")) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(fs.readFileSync(path.join(__dirname, "..", "novo", "index.html"))); }
    if (u.pathname.startsWith("/gerenciador-pericias/")) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(fs.readFileSync(APP)); }
  }
  if (u.pathname === "/__claude_ultimo") { res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }); return res.end(JSON.stringify(claudeUltimo)); }
  if (host === "api.anthropic.com") {
    // API do Claude simulada (com CORS, como a real com o cabeçalho de acesso direto do navegador)
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, x-api-key, anthropic-version, anthropic-dangerous-direct-browser-access", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
    if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
    const ok = req.headers["x-api-key"] === "sk-ant-teste" && req.headers["anthropic-version"] && req.headers["anthropic-dangerous-direct-browser-access"] === "true";
    if (!ok) { res.writeHead(401, { ...cors, "Content-Type": "application/json" }); return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })); }
    if (u.pathname === "/v1/models") { res.writeHead(200, { ...cors, "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "claude-sonnet-5-5" }] })); }
    if (u.pathname === "/v1/messages" && req.method === "POST") {
      let corpo = ""; req.on("data", (c) => (corpo += c));
      req.on("end", () => {
        let j = {}; try { j = JSON.parse(corpo); } catch (e) {}
        const cont = ((j.messages || [])[0] || {}).content || [];
        claudeUltimo = { modelo: j.model, ferramenta: j.tool_choice && j.tool_choice.name, docs: cont.filter((x) => x.type === "document").length, titulos: cont.filter((x) => x.type === "document").map((x) => x.title), texto: (cont.find((x) => x.type === "text") || {}).text ? true : false, esquema: !!(j.tools && j.tools[0] && j.tools[0].input_schema && j.tools[0].input_schema.type === "object") };
        const entrada = j.tool_choice && j.tool_choice.name === "registrar_texto" ? { assunto: "Assunto variado", corpo: "Olá {nome}, conheça: {link}. {remetente}" } : {
          resumo: "Revisional de contrato bancário com planilha do autor.", areaProvavel: "Bancária", objeto: "Recalcular o contrato", confianca: "alta",
          achados: [{ categoria: "Cálculo", gravidade: "erro", titulo: "Juros capitalizados sem previsão (Claude)", detalhe: "A planilha capitaliza juros mensalmente.", efeito: "Aumenta o saldo.", fonte: "peticao_inicial.pdf, p. 1", trecho: "juros" },
                    { categoria: "Documentos", gravidade: "verificar", titulo: "Extratos ausentes", detalhe: "Faltam extratos de 2023.", efeito: "Impede conferir.", fonte: "quesitos.pdf, p. 1", trecho: "" }],
          documentos: [], linhaDoTempo: [], prazos: [], lacunas: [] };
        res.writeHead(200, { ...cors, "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "msg_teste", type: "message", role: "assistant", model: j.model, stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: j.tool_choice.name, input: entrada }], usage: { input_tokens: 1000, output_tokens: 200 } }));
      });
      return;
    }
  }
  if (host === "comunicaapi.pje.jus.br" && u.pathname === "/api/v1/comunicacao") {
    // DJEN simulado: uma nomeação pelo nome do perito e uma intimação no processo de teste
    djenPedidos.push(Object.fromEntries(u.searchParams));
    const q = u.searchParams;
    const itens = [];
    if (q.get("nomeParte")) itens.push({ id: 900001, data_disponibilizacao: "2026-10-14", siglaTribunal: "TJGO", tipoComunicacao: "Intimação", nomeOrgao: "2ª Vara Cível da Comarca de Cidade Exemplo", texto: "<p>DECISÃO</p><p>Nomeio como perito o contador " + q.get("nomeParte").toUpperCase() + ", que deverá apresentar proposta de honorários em 5 dias.</p>", numero_processo: "00000990020268090001", numeroprocessocommascara: "0000099-00.2026.8.09.0001", tipoDocumento: "Decisão", nomeClasse: "Procedimento Comum Cível", hash: "hashNomeacao01", destinatarios: [{ nome: q.get("nomeParte").toUpperCase(), polo: "P" }] });
    if (q.get("numeroProcesso") === NUM.replace(/\D/g, "")) itens.push({ id: 900002, data_disponibilizacao: "2026-10-13", siglaTribunal: "TJGO", tipoComunicacao: "Intimação", nomeOrgao: "3ª Vara Cível de Goiânia", texto: "Fica o perito intimado para manifestar-se sobre os quesitos complementares no prazo de 15 dias.", numero_processo: NUM.replace(/\D/g, ""), numeroprocessocommascara: NUM, hash: "hashIntimacao2" });
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ status: "success", message: "", count: itens.length, items: itens }));
  }
  if (u.pathname === "/__djen_pedidos") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(djenPedidos)); }
  if (host === "script.google.com") {
    let corpo = ""; req.on("data", (c) => (corpo += c));
    req.on("end", () => {
      let j = {}; try { j = JSON.parse(corpo); } catch (e) {}
      res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      if (j.acao === "demo") {
        const usados = demoUsados[j.email] || 0, k = Math.min(Number(j.n) || 0, Math.max(0, 3 - usados));
        demoUsados[j.email] = usados + k;
        return res.end(JSON.stringify({ permitidos: k, restantes: 3 - usados - k, limite: 3 }));
      }
      if (j.acao === "checkout") return res.end(JSON.stringify({ ok: true, url: "https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=teste-" + j.plano + "&email=" + encodeURIComponent(j.email) }));
      // o Apps Script de verdade recusa domínios que não recebem e-mail (MX); aqui, um domínio inventado
      if (/@dominio-inventado-xyz\.com\.br$/.test(j.email || "")) return res.end(JSON.stringify({ ativo: false, validade: "", emailInvalido: true, erro: "O domínio @dominio-inventado-xyz.com.br não recebe e-mails. Confira se o endereço está certo.", demoRestantes: 0, demoLimite: 3 }));
      if (j.email === "novo@gmail.com" || j.email === "demo@gmail.com") return res.end(JSON.stringify({ ativo: false, validade: "", demoRestantes: Math.max(0, 3 - (demoUsados[j.email] || 0)), demoLimite: 3 }));
      res.end(JSON.stringify({ ativo: true, validade: "2026-12-31" }));
    });
    return;
  }
  res.writeHead(404); res.end();
}).listen(8443, "127.0.0.1", () => console.log("servidor de teste em 8443"));
