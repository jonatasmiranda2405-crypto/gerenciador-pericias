// Documento offscreen: é o único lugar da extensão que segura arquivos grandes na memória.
// 1) ZIP para download (botão "Baixar todos os PDFs"): monta e devolve uma URL blob.
// 2) Autos para o Gerenciador de Perícia: baixa UM arquivo por vez com a sessão do perito no PROJUDI,
//    tira o PDF de dentro do .p7s quando preciso e entrega em partes à aba do Gerenciador de Perícia.
//    O próximo arquivo só é baixado depois que o site confirma que gravou o anterior.
const blobUrls = new Set();
const pedidos = new Map(); // pedidoId -> { arquivos: [...] }
const PARTE = 4 * 1024 * 1024;   // 4 MB por mensagem
const TENTATIVAS = 3;
// Tamanho de cada parte do ZIP (processos grandes saem em vários ZIPs, sem deixar arquivo de fora).
const ZIP_PARTE_BYTES = 700 * 1024 * 1024;
const ZIP_PARTE_ARQUIVOS = 1500;

function uniqueName(name, used) {
  if (!used.has(name)) { used.add(name); return name; }
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  let i = 2;
  while (used.has(`${base} (${i})${ext}`)) i++;
  const n = `${base} (${i})${ext}`;
  used.add(n);
  return n;
}

async function fetchBytes(url) {
  const r = await fetch(url, { credentials: "include" });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  const data = new Uint8Array(await r.arrayBuffer());
  return { data, ct };
}

const ehPdf = (d) => d[0] === 0x25 && d[1] === 0x50 && d[2] === 0x44 && d[3] === 0x46; // %PDF
const inicioTexto = (d, n) => new TextDecoder("latin1").decode(d.subarray(0, n || 4096));
// Parece HTML (decisão/despacho do PROJUDI)? Aceita BOM e espaços antes do primeiro "<".
const pareceHtml = (d) => d.length > 8 && /^(\xef\xbb\xbf|\xff\xfe|\xfe\xff)?\s*</.test(inicioTexto(d, 512)) &&
  /<(html|body|p|div|table|span|br|font|meta|head|style|!doctype)\b/i.test(inicioTexto(d));
// Página de login ou de sessão expirada do PROJUDI no lugar do documento.
const paginaDeSessao = (d) => {
  const t = inicioTexto(d, 20000);
  if (/type\s*=\s*["']?password/i.test(t) || /action\s*=\s*["'][^"']*LogOn/i.test(t)) return true;
  // aviso curto de sessão (um documento de verdade é bem maior que isso)
  return d.length < 3000 && /sess[aã]o (expirada|encerrada)|efetue (o )?login/i.test(t);
};

// HTML salvo fora do PROJUDI perde o "charset" que vinha no cabeçalho da resposta:
// grava a codificação dentro do arquivo para os acentos abrirem certos.
function comCharset(data, ct) {
  const t = inicioTexto(data, 4096);
  if (/<meta[^>]+charset/i.test(t)) return data;
  let cs = (ct.match(/charset=([\w-]+)/i) || [])[1];
  if (!cs) { try { new TextDecoder("utf-8", { fatal: true }).decode(data); cs = "utf-8"; } catch (_) { cs = "windows-1252"; } }
  const meta = new TextEncoder().encode(`<meta charset="${cs}">\n`);
  const out = new Uint8Array(meta.length + data.length);
  out.set(meta, 0); out.set(data, meta.length);
  return out;
}

// Baixa um arquivo do PROJUDI e devolve os bytes do documento.
// PDF: tira de dentro do .p7s quando preciso. HTML: idem, confere que é mesmo o documento
// (e não a página de login) e grava a codificação. Outros formatos: tira do .p7s se der.
async function obterArquivo(f) {
  const formato = f.formato || (f.isPdf ? "pdf" : "html");
  let ultimo;
  for (let t = 1; t <= TENTATIVAS; t++) {
    try {
      const { data, ct } = await fetchBytes(f.url);
      if (formato === "pdf") {
        if (ehPdf(data)) return data;
        if (ct.includes("text/html")) throw new Error("o PROJUDI devolveu uma página no lugar do PDF (sessão expirada?)");
        const pdf = pdfDeP7s(data);           // assinatura .p7s com o PDF dentro
        if (pdf) return pdf;
        throw new Error("arquivo sem PDF reconhecível");
      }
      if (formato === "html") {
        let doc = data;
        if (!pareceHtml(doc) && pareceP7s(doc)) doc = conteudoDeP7s(doc, pareceHtml) || doc;
        if (!pareceHtml(doc)) {
          if (ehPdf(doc)) return doc;          // alguns "HTML" já vêm convertidos em PDF
          throw new Error("o arquivo não trouxe o documento HTML");
        }
        if (paginaDeSessao(doc)) throw new Error("o PROJUDI devolveu a tela de login (sessão expirada?)");
        return comCharset(doc, ct);
      }
      if (pareceP7s(data)) return conteudoDeP7s(data) || data;
      return data;
    } catch (e) {
      ultimo = e;
      await new Promise((r) => setTimeout(r, 800 * t));
    }
  }
  throw ultimo;
}

// Índice e relatório de falhas que vão dentro do ZIP.
function csv(v) { return '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"'; }
function textoBytes(s) { return new TextEncoder().encode(s); }
function anexosDoRelatorio(files, resultados) {
  const linhas = [["movimentacao", "tipo_movimentacao", "data", "formato", "arquivo", "situacao", "motivo"].map(csv).join(";")];
  files.forEach((f, i) => {
    const r = resultados[i] || {};
    linhas.push([f.mov, f.tipo, f.data, f.formato || (f.isPdf ? "pdf" : "html"), f.zipName, r.ok ? "baixado" : "faltou", r.erro || ""].map(csv).join(";"));
  });
  const anexos = [{ name: "INDICE.csv", data: textoBytes("\ufeff" + linhas.join("\r\n") + "\r\n") }];
  const falhas = files.map((f, i) => [f, resultados[i] || {}]).filter(([, r]) => !r.ok);
  if (falhas.length) {
    const txt = "Arquivos que não entraram neste ZIP\r\n" +
      "(a extensão tenta baixá-los avulsos na mesma pasta; se faltar algum, abra no PROJUDI)\r\n\r\n" +
      falhas.map(([f, r]) => `Mov. ${f.mov || "?"} · ${f.zipName} — ${r.erro || "falhou"}`).join("\r\n") + "\r\n";
    anexos.push({ name: "LEIA-ME_FALHAS.txt", data: textoBytes(txt) });
  }
  return anexos;
}

let zipsAtivos = 0;
const restantes = () => blobUrls.size + pedidos.size + zipsAtivos;

async function montarZip(msg) {
  const { files, tabId, jobId, zipFilename, folder } = msg;
  const maxArquivos = Math.max(1, Number(msg.parteArquivos) || ZIP_PARTE_ARQUIVOS);
  const fim = (r) => chrome.runtime.sendMessage({ type: "ZIP_PRONTO", jobId, tabId, zipFilename, folder, ...r }).catch(() => {});
  const progresso = (text, atual, total) => chrome.runtime.sendMessage({ type: "ZIP_PROGRESS", tabId, text, atual, total }).catch(() => {});
  zipsAtivos++;
  try {
    let out = [];
    let tamanhoParte = 0;
    let parte = 0, bytesTotais = 0;
    const failed = [];
    const resultados = [];   // um por arquivo, na ordem da lista: { id, ok, erro }
    let used = new Set();
    const nomeParte = (n) => zipFilename.replace(/\.zip$/i, "") + `_parte${n}.zip`;
    // Processo grande vira ZIP em partes: nenhum arquivo fica de fora por limite de memória
    // ou do formato ZIP (4 GB / 65 mil arquivos). Cada parte é baixada assim que fica pronta.
    async function fecharParte() {
      parte++;
      progresso(`Montando a parte ${parte} do ZIP (${out.length} arquivos)…`, null, null);
      const blob = buildZip(out);
      const url = URL.createObjectURL(blob);
      blobUrls.add(url);
      bytesTotais += blob.size;
      const r = await chrome.runtime.sendMessage({ type: "ZIP_PARTE", jobId, tabId, url, filename: `${folder}/${nomeParte(parte)}` }).catch(() => null);
      if (!r || !r.ok) throw new Error(`não foi possível salvar a parte ${parte} do ZIP`);
      out = []; tamanhoParte = 0; used = new Set();
    }
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      progresso(`Buscando ${i + 1}/${files.length}…`, i, files.length);
      try {
        const data = await obterArquivo(f);
        if (out.length && (tamanhoParte + data.length > ZIP_PARTE_BYTES || out.length >= maxArquivos)) await fecharParte();
        // guarda como Blob (o Chrome pode tirar da memória) e já calcula o CRC do ZIP
        out.push({ name: uniqueName(f.zipName, used), data: new Blob([data]), crc: crc32(data), size: data.length });
        tamanhoParte += data.length;
        resultados.push({ id: f.idArquivo, ok: true, parte: parte + 1 });
      } catch (e) {
        if (/parte \d+ do ZIP/.test(String(e && e.message))) throw e;
        failed.push({ ...f, erro: String(e && e.message || e) });
        resultados.push({ id: f.idArquivo, ok: false, erro: String(e && e.message || e) });
      }
      await new Promise((r) => setTimeout(r, 120)); // ritmo gentil com o servidor do tribunal
    }
    if (!resultados.some((r) => r.ok)) { fim({ ok: false, failed, resultados, error: "Nenhum arquivo pôde ser obtido. Confira se o login no PROJUDI ainda está ativo." }); return; }
    progresso(`Montando o ZIP (${out.length} arquivos)…`, files.length, files.length);
    for (const a of anexosDoRelatorio(files, resultados)) {
      out.push({ name: uniqueName(a.name, used), data: new Blob([a.data]), crc: crc32(a.data), size: a.data.length });
    }
    const blob = buildZip(out);
    const url = URL.createObjectURL(blob);
    blobUrls.add(url);
    bytesTotais += blob.size;
    const partes = parte ? parte + 1 : 1;
    fim({ ok: true, url, zipFilename: parte ? nomeParte(partes) : zipFilename, partes,
      count: resultados.filter((r) => r.ok).length, bytes: bytesTotais, failed, resultados });
  } catch (e) {
    fim({ ok: false, failed: files, error: String(e && e.message || e) });
  } finally {
    zipsAtivos--;
  }
}

function base64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => { const s = String(fr.result); resolve(s.slice(s.indexOf(",") + 1)); };
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen") return;

  // Responde na hora e trabalha em segundo plano: com muitos arquivos o ZIP leva mais de 5 min,
  // e o Chrome fecha mensagens que esperam resposta por tanto tempo
  // ("message channel closed before a response was received"). O resultado volta em ZIP_PRONTO.
  if (msg.type === "BUILD_ZIP") {
    sendResponse({ ok: true, iniciado: true });
    montarZip(msg);
    return;
  }

  if (msg.type === "REVOKE") {
    if (blobUrls.has(msg.url)) { URL.revokeObjectURL(msg.url); blobUrls.delete(msg.url); }
    sendResponse({ remaining: restantes() });
  }

  // O service worker entrega a lista de arquivos de um pedido antes de a aba do Gerenciador de Perícia conectar.
  if (msg.type === "PREPARAR") {
    pedidos.set(msg.pedidoId, { arquivos: msg.arquivos, tabProjudi: msg.tabProjudi });
    sendResponse({ ok: true });
  }

  if (msg.type === "ESQUECER") {
    pedidos.delete(msg.pedidoId);
    sendResponse({ remaining: restantes() });
  }
});

// Conversa com o periciaflow.js (aba do Gerenciador de Perícia), um arquivo por vez:
//   → { pedidoId }                      começa
//   ← { arquivo: meta, partes: n }      cabeçalho de um arquivo
//   ← { i, data }                       uma parte (base64);   → { ack: i }
//   ← { fimArquivo: true }                                       → { salvo: true } (site gravou)
//   ← { falha: meta, erro }             arquivo que não deu   → { salvo: true }
//   ← { fim: true, resumo }
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "pf-autos") return;
  let ped = null, pedidoId = null;
  let idx = 0, blob = null, parte = 0, totalPartes = 0;
  const resumo = { gravados: 0, falhas: [] };
  const status = (text) => ped?.tabProjudi != null &&
    chrome.runtime.sendMessage({ type: "ZIP_PROGRESS", tabId: ped.tabProjudi, text }).catch(() => {});

  async function proximoArquivo() {
    // número no ícone da extensão: quantos arquivos faltam; no fim, o check
    chrome.runtime.sendMessage({ type: "PF_BADGE", texto: idx >= ped.arquivos.length ? "✓" : String(ped.arquivos.length - idx) }).catch(() => {});
    if (idx >= ped.arquivos.length) {
      port.postMessage({ fim: true, resumo });
      status(`Concluído: ${resumo.gravados} arquivo(s) no Gerenciador de Perícia.` + (resumo.falhas.length ? ` ${resumo.falhas.length} falharam.` : ""));
      pedidos.delete(pedidoId);
      return;
    }
    const f = ped.arquivos[idx];
    const meta = { idArquivo: f.idArquivo, nome: f.nome, fase: f.fase, data: f.data, mov: f.mov, tipoMov: f.tipo, ordem: idx + 1, total: ped.arquivos.length };
    status(`Enviando ao Gerenciador de Perícia ${idx + 1}/${ped.arquivos.length}…`);
    try {
      const bytes = await obterArquivo(f);
      const formato = f.formato || (f.isPdf ? "pdf" : "html");
      blob = new Blob([bytes], { type: ehPdf(bytes) ? "application/pdf" : formato === "html" ? "text/html" : "application/octet-stream" });
      parte = 0; totalPartes = Math.max(1, Math.ceil(blob.size / PARTE));
      port.postMessage({ arquivo: { ...meta, tamanho: blob.size, mime: blob.type }, partes: totalPartes });
      await enviarParte();
    } catch (e) {
      resumo.falhas.push(f.nome);
      port.postMessage({ falha: meta, erro: String(e && e.message || e) });
    }
  }

  async function enviarParte() {
    if (parte >= totalPartes) { blob = null; port.postMessage({ fimArquivo: true }); return; }
    const data = await base64(blob.slice(parte * PARTE, (parte + 1) * PARTE));
    port.postMessage({ i: parte, data });
  }

  port.onMessage.addListener(async (m) => {
    try {
      if (m.pedidoId) {
        pedidoId = m.pedidoId; ped = pedidos.get(pedidoId);
        if (!ped) { port.postMessage({ erro: "Este pedido expirou. Peça os autos de novo." }); return; }
        idx = 0;
        await proximoArquivo();
      } else if (typeof m.ack === "number") {
        parte = m.ack + 1;
        await enviarParte();
      } else if (m.salvo) {
        if (m.ok) resumo.gravados++;
        else if (m.ok === false) resumo.falhas.push(ped.arquivos[idx]?.nome || "?");
        idx++;
        await proximoArquivo();
      }
    } catch (e) {
      port.postMessage({ erro: "Falha na transferência: " + (e && e.message || e) });
    }
  });
});
