(() => {
  if (window.__projudiPdfLoaded) return;
  window.__projudiPdfLoaded = true;

  const TOGGLE_SEL = 'img[id^="MostrarArquivos_"]';
  const LINK_SEL = 'a[href*="Id_MovimentacaoArquivo"]';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Download via extensão ----------
  let reqId = 0;
  const pending = new Map();
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__projudiPdf !== "res") return;
    const cb = pending.get(ev.data.id);
    if (cb) { pending.delete(ev.data.id); cb(ev.data); }
  });
  let onProgress = null;
  window.addEventListener("message", (ev) => {
    if (ev.source === window && ev.data && ev.data.__projudiPdf === "progress" && onProgress)
      onProgress(ev.data.text, ev.data.total ? { atual: ev.data.atual, total: ev.data.total } : null);
  });
  // Fim do ZIP (chega quando o trabalho termina, mesmo depois de muitos minutos)
  const zipEsperas = new Map();
  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.__projudiPdf !== "zipfim") return;
    const cb = zipEsperas.get(ev.data.jobId);
    if (cb) { zipEsperas.delete(ev.data.jobId); cb(ev.data.res || { ok: false }); }
  });
  const esperarZip = (jobId) => new Promise((resolve) => zipEsperas.set(jobId, resolve));

  function request(payload, timeoutMs) {
    return new Promise((resolve) => {
      const id = ++reqId;
      pending.set(id, resolve);
      window.postMessage({ __projudiPdf: "req", id, ...payload }, window.location.origin);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ ok: false, error: "tempo esgotado" }); } }, timeoutMs);
    });
  }

  // ---------- Leitura da página ----------
  function numeroProcesso() {
    const m = document.body.innerText.match(/\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4}/);
    return m ? m[0] : "processo";
  }

  // Dados da capa do processo, quando a tela os mostrar. Tudo é opcional:
  // o Gerenciador de Perícia só exige o número; o resto ajuda a preencher a perícia nova.
  const ROTULOS = {
    classe: /^classe( processual)?$/i,
    assunto: /^assuntos?$/i,
    serventia: /^(serventia|ju[ií]zo|vara|[oó]rg[aã]o julgador)$/i,
    comarca: /^comarca$/i,
    valorCausa: /^valor( da)? causa$/i,
    poloAtivo: /^(polo ativo|autor(es)?|requerente(s)?|exequente(s)?)$/i,
    poloPassivo: /^(polo passivo|r[eé]u(s)?|requerido(s)?|executado(s)?)$/i,
    distribuicao: /^(data (de|da) )?distribui[cç][aã]o$/i
  };
  function lerCapa() {
    const capa = {};
    const limpa = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const candidatos = document.querySelectorAll("td, th, dt, label, span, div, b, strong");
    for (const el of candidatos) {
      if (el.children.length > 1) continue;
      const rotulo = limpa(el.textContent).replace(/:$/, "");
      if (!rotulo || rotulo.length > 40) continue;
      for (const [campo, re] of Object.entries(ROTULOS)) {
        if (capa[campo] || !re.test(rotulo)) continue;
        // valor: próximo irmão; senão a próxima célula da linha; senão o texto depois dos dois-pontos
        let alvo = el.nextElementSibling;
        if (!alvo && el.parentElement && el.parentElement.tagName !== "TR") alvo = el.parentElement.nextElementSibling;
        const valor = limpa(alvo && alvo.innerText);
        if (valor && valor.length < 300 && !ROTULOS[campo].test(valor)) capa[campo] = valor;
      }
    }
    return capa;
  }

  function sanitize(name) {
    return name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/\s+/g, " ").trim().slice(0, 150);
  }

  function filesRowFor(toggle) {
    const row = toggle.closest("tr");
    return row ? row.nextElementSibling : null;
  }

  // A movimentação "abriu" quando a lista de arquivos dela apareceu (mesmo vazia).
  function isLoaded(toggle) {
    const n = filesRowFor(toggle);
    return !!(n && (n.querySelector("ul.lista_arquivos") || n.querySelector(LINK_SEL)));
  }
  const quantosLinks = (toggle) => { const n = filesRowFor(toggle); return n ? n.querySelectorAll(LINK_SEL).length : 0; };
  // Movimentação com muitos arquivos: a lista pode chegar aos poucos. Só segue quando o número
  // de arquivos parar de mudar por 1,2 s (no máximo 15 s a mais), para não pegar a lista pela metade.
  async function listaEstavel(toggle) {
    let antes = quantosLinks(toggle), parado = Date.now();
    await sleep(250);
    if (quantosLinks(toggle) === antes) return;   // chegou inteira (o normal)
    antes = quantosLinks(toggle); parado = Date.now();
    const fim = Date.now() + 15000;
    while (Date.now() < fim && Date.now() - parado < 1200) {
      await sleep(200);
      const agora = quantosLinks(toggle);
      if (agora !== antes) { antes = agora; parado = Date.now(); }
    }
  }
  const linhaVazia = (toggle) => { const n = filesRowFor(toggle); return !n || !n.textContent.trim(); };

  // Abre as movimentações em até 3 passadas. Quem não abriu na primeira (servidor lento) ganha
  // mais tempo nas seguintes. Só clica de novo se a linha continuar vazia: clicar numa lista que
  // ainda está carregando a fecharia.
  const ESPERA_POR_PASSADA = [10000, 20000, 30000];
  async function expandAll(onProgress) {
    const toggles = [...document.querySelectorAll(TOGGLE_SEL)];
    for (let passada = 0; passada < ESPERA_POR_PASSADA.length; passada++) {
      const pendentes = toggles.filter((t) => !isLoaded(t));
      if (!pendentes.length) break;
      let i = 0;
      for (const t of pendentes) {
        i++;
        const prontas = toggles.length - pendentes.length + i - 1;
        onProgress(passada ? `Reabrindo movimentações que não carregaram… ${i}/${pendentes.length}` : `Abrindo movimentações… ${prontas + 1}/${toggles.length}`,
          { atual: prontas, total: toggles.length, fase: "abrir" });
        if (isLoaded(t)) continue;
        if (passada === 0 || linhaVazia(t)) (t.closest("a") || t).click();
        const limite = Date.now() + ESPERA_POR_PASSADA[passada];
        while (!isLoaded(t) && Date.now() < limite) await sleep(150);
        if (isLoaded(t)) await listaEstavel(t);
      }
    }
    return toggles;
  }

  // Número, tipo e data da movimentação, lidos do texto da linha.
  // Ex.: "261\tJuntada -> Petição -> Impugnação\nQuesitos... 26/08/2026 17:17:11 HELVECIO..."
  function rowInfo(row) {
    const txt = row ? row.innerText || "" : "";
    const mov = (txt.match(/^\s*(\d+)/) || [])[1] || "";
    const semNumero = txt.replace(/^\s*\d+\s*/, "");
    const primeira = (semNumero.split(/\n/).map((l) => l.trim()).find(Boolean) || "")
      .replace(/\s*\d{2}\/\d{2}\/\d{4}.*$/, "")        // tira data/hora se vier na mesma linha
      .replace(/\s*->\s*/g, " - ")
      .trim();
    const d = txt.match(/(\d{2})\/(\d{2})\/(\d{4})/);
    return { mov, tipo: primeira || "Movimentação", data: d ? `${d[3]}-${d[2]}-${d[1]}` : "" };
  }

  // Formato pelo nome do arquivo (sem o .p7s da assinatura).
  function formatoDe(nome) {
    if (/\.pdf$/i.test(nome)) return "pdf";
    if (/\.html?$/i.test(nome)) return "html";
    return "outro";
  }

  // Inventário completo: todos os arquivos de todas as movimentações, de qualquer formato.
  function collectFiles(toggles) {
    const files = [];
    const seen = new Set();
    const naoAbriram = [];
    for (const t of toggles) {
      const row = t.closest("tr");
      const info = rowInfo(row);
      if (!isLoaded(t)) { naoAbriram.push(info.mov || "?"); continue; }
      const filesRow = filesRowFor(t);
      filesRow.querySelectorAll("ul.lista_arquivos li, li").forEach((li) => {
        const a = li.querySelector(LINK_SEL);
        if (!a || seen.has(a.href)) return;
        seen.add(a.href);
        const d = li.querySelector("[nome_arquivo]");
        const bruto = ((d && d.getAttribute("nome_arquivo")) || a.innerText || a.title || "").trim() || "documento";
        const assinado = /\.p7s$/i.test(bruto);
        let name = bruto.replace(/\.p7s$/i, "");
        const formato = formatoDe(name);
        if (formato === "outro" && !/\.[a-z0-9]{2,5}$/i.test(name)) name += assinado ? ".p7s" : "";
        const idArquivo = (a.href.match(/Id_MovimentacaoArquivo=([^&#]+)/) || [])[1] || `${info.mov}-${sanitize(name)}`;
        files.push({ url: a.href, idArquivo, mov: info.mov, name, formato, assinado, isPdf: formato === "pdf", tipo: info.tipo, data: info.data });
      });
    }
    return { files, naoAbriram, movimentacoes: toggles.length };
  }

  // Lista no formato do ZIP: "261 - Juntada - Petição/2026-08-26_arquivo.pdf".
  // O importador de ZIP do Gerenciador de Perícia usa a pasta como fase e a data do nome.
  function paraZip(f) {
    const fase = f.mov ? `${String(f.mov).padStart(3, "0")} - ${sanitize(f.tipo).slice(0, 80)}` : "";
    const nome = (f.data ? `${f.data}_` : "") + sanitize(f.name);
    return {
      url: f.url, isPdf: f.isPdf, formato: f.formato,
      zipName: (fase ? fase + "/" : "") + nome,
      // usados no envio ao Gerenciador de Perícia
      idArquivo: f.idArquivo, nome, fase, mov: f.mov, tipo: f.tipo, data: f.data
    };
  }

  // Lê (ou relê) o processo inteiro e guarda o inventário.
  let inventario = null;
  async function inventariar(setProgresso) {
    const toggles = await expandAll(setProgresso);
    const r = collectFiles(toggles);
    inventario = { ...r, proc: sanitize(numeroProcesso()), quando: Date.now() };
    return inventario;
  }

  // ---------- Interface ----------
  const FORMATOS = { pdf: "PDF", html: "HTML", outro: "Outros" };
  const FILTROS = {
    tudo: { rotulo: "Tudo", aceita: () => true },
    pdf: { rotulo: "Só PDF", aceita: (f) => f.formato === "pdf" },
    html: { rotulo: "Só HTML", aceita: (f) => f.formato === "html" }
  };
  const lerPref = (k, padrao) => { try { return localStorage.getItem("projudiPdf." + k) || padrao; } catch (_) { return padrao; } };
  const gravarPref = (k, v) => { try { localStorage.setItem("projudiPdf." + k, v); } catch (_) {} };
  const el = (tag, cls, texto) => { const e = document.createElement(tag); if (cls) e.className = cls; if (texto != null) e.textContent = texto; return e; };

  function buildUI() {
    const box = document.createElement("div");
    box.id = "projudi-pdf-box";
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", "PROJUDI PDFs");
    box.innerHTML = `
      <div class="ppd-topo">
        <span class="ppd-logo" aria-hidden="true">⬇</span>
        <div class="ppd-titulo"><b>PROJUDI PDFs</b><span id="projudi-pdf-proc"></span></div>
        <button class="ppd-icone" id="projudi-pdf-min" type="button" title="Minimizar" aria-label="Minimizar">–</button>
        <button class="ppd-icone" id="projudi-pdf-close" type="button" title="Fechar" aria-label="Fechar">×</button>
      </div>
      <div class="ppd-corpo">
        <div class="ppd-revisao" id="projudi-pdf-revisao">
          <div class="ppd-cards">
            <div class="ppd-card" data-f="pdf"><span class="ppd-rot">PDF</span><b class="ppd-num">–</b><span class="ppd-sub">baixados –</span><i class="ppd-barra"><i></i></i></div>
            <div class="ppd-card" data-f="html"><span class="ppd-rot">HTML</span><b class="ppd-num">–</b><span class="ppd-sub">baixados –</span><i class="ppd-barra"><i></i></i></div>
            <div class="ppd-card" data-f="outro"><span class="ppd-rot">Outros</span><b class="ppd-num">–</b><span class="ppd-sub">baixados –</span><i class="ppd-barra"><i></i></i></div>
          </div>
          <div class="ppd-linha">
            <span id="projudi-pdf-movs">Arquivos ainda não revisados neste processo.</span>
            <button type="button" class="ppd-link" id="projudi-pdf-revisar">Revisar agora</button>
          </div>
        </div>
        <div class="ppd-filtro" id="projudi-pdf-filtro" role="radiogroup" aria-label="O que baixar">
          <button type="button" role="radio" data-f="tudo">Tudo</button>
          <button type="button" role="radio" data-f="pdf">Só PDF</button>
          <button type="button" role="radio" data-f="html">Só HTML</button>
        </div>
        <button id="projudi-pdf-btn" class="ppd-principal" type="button">⬇ Baixar (ZIP)</button>
        <button id="projudi-pdf-send" class="ppd-secundario" type="button">↗ Enviar ao Gerenciador de Perícia</button>
        <div class="ppd-progresso" id="projudi-pdf-progresso" hidden><i></i></div>
        <div id="projudi-pdf-status" aria-live="polite"></div>
        <details class="ppd-faltam" id="projudi-pdf-faltam" hidden>
          <summary></summary>
          <ul></ul>
          <button type="button" class="ppd-secundario" id="projudi-pdf-refazer">↻ Baixar de novo só os que faltaram</button>
        </details>
        <details class="ppd-lic" id="projudi-pdf-licbox" open>
          <summary id="projudi-pdf-lic-resumo">Assinatura</summary>
          <div id="projudi-pdf-lic">
            <div id="projudi-pdf-lic-info"></div>
            <form id="projudi-pdf-lic-form" hidden>
              <input id="projudi-pdf-email" type="email" placeholder="e-mail da assinatura" autocomplete="email" required>
              <button type="submit">Ativar</button>
            </form>
            <div id="projudi-pdf-assinar" hidden></div>
          </div>
        </details>
      </div>`;
    document.body.appendChild(box);
    const $ = (sel) => box.querySelector(sel);
    const btn = $("#projudi-pdf-btn");
    const sendBtn = $("#projudi-pdf-send");
    const status = $("#projudi-pdf-status");
    const barra = $("#projudi-pdf-progresso");
    const faltamBox = $("#projudi-pdf-faltam");
    $("#projudi-pdf-proc").textContent = numeroProcesso() === "processo" ? "" : numeroProcesso();
    requestAnimationFrame(() => box.classList.add("ppd-entrou"));

    // ---------- minimizar / fechar ----------
    const minimizar = (sim) => { box.classList.toggle("ppd-mini", sim); gravarPref("mini", sim ? "1" : ""); };
    $("#projudi-pdf-min").onclick = (e) => { e.stopPropagation(); minimizar(true); };
    box.addEventListener("click", (e) => { if (box.classList.contains("ppd-mini") && !e.target.closest("#projudi-pdf-close")) minimizar(false); });
    $("#projudi-pdf-close").onclick = (e) => { e.stopPropagation(); box.classList.add("ppd-saindo"); setTimeout(() => box.remove(), 220); };
    if (lerPref("mini", "")) box.classList.add("ppd-mini");

    // ---------- progresso ----------
    let ocupado = false;
    const setStatus = (t, tipo) => { status.textContent = t || ""; status.dataset.tipo = tipo || ""; };
    function progresso(texto, p) {
      setStatus(texto);
      const m = !p && String(texto || "").match(/(\d+)\s*\/\s*(\d+)/);
      const atual = p ? p.atual : m ? Number(m[1]) - 1 : null;
      const total = p ? p.total : m ? Number(m[2]) : null;
      if (total) {
        barra.hidden = false;
        barra.classList.remove("ppd-indef");
        barra.firstElementChild.style.width = `${Math.max(2, Math.min(100, ((atual + 1) / total) * 100))}%`;
      }
    }
    const barraIndefinida = () => { barra.hidden = false; barra.classList.add("ppd-indef"); };
    const fimBarra = () => { barra.firstElementChild.style.width = "100%"; setTimeout(() => { if (!ocupado) barra.hidden = true; }, 900); };

    // ---------- filtro Tudo / Só PDF / Só HTML ----------
    let filtro = FILTROS[lerPref("filtro", "tudo")] ? lerPref("filtro", "tudo") : "tudo";
    const filtroBts = [...box.querySelectorAll("#projudi-pdf-filtro button")];
    function desenharFiltro() {
      for (const b of filtroBts) {
        const on = b.dataset.f === filtro;
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", on);
        const n = inventario ? inventario.files.filter(FILTROS[b.dataset.f].aceita).length : null;
        b.textContent = FILTROS[b.dataset.f].rotulo + (n != null ? ` · ${n}` : "");
      }
      desenharBotao();
    }
    filtroBts.forEach((b) => (b.onclick = () => { filtro = b.dataset.f; gravarPref("filtro", filtro); desenharFiltro(); }));

    // ---------- revisão: quantos há de cada formato e quantos já foram baixados ----------
    const situacao = new Map(); // idArquivo -> { ok, avulso, erro }
    function animarNumero(alvo, valor) {
      const de = Number(alvo.dataset.v || 0);
      alvo.dataset.v = valor;
      if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) { alvo.textContent = valor; return; }
      const t0 = performance.now();
      const passo = (t) => {
        const k = Math.min(1, (t - t0) / 500);
        alvo.textContent = Math.round(de + (valor - de) * (1 - Math.pow(1 - k, 3)));
        if (k < 1) requestAnimationFrame(passo);
      };
      requestAnimationFrame(passo);
    }
    function desenharRevisao() {
      if (!inventario) return;
      const { files, naoAbriram, movimentacoes } = inventario;
      for (const card of box.querySelectorAll(".ppd-card")) {
        const lista = files.filter((f) => f.formato === card.dataset.f);
        const feitos = lista.filter((f) => situacao.get(f.idArquivo)?.ok || situacao.get(f.idArquivo)?.avulso).length;
        const tentados = lista.filter((f) => situacao.has(f.idArquivo)).length;
        animarNumero(card.querySelector(".ppd-num"), lista.length);
        card.querySelector(".ppd-sub").textContent = tentados ? `${feitos} de ${lista.length} baixados` : lista.length ? "a baixar" : "nenhum";
        card.querySelector(".ppd-barra i").style.width = lista.length ? `${(feitos / lista.length) * 100}%` : "0";
        card.classList.toggle("ppd-completo", lista.length > 0 && feitos === lista.length);
        card.classList.toggle("ppd-falta", tentados > 0 && feitos < tentados);
        card.classList.toggle("ppd-vazio", !lista.length);
      }
      const movs = $("#projudi-pdf-movs");
      movs.textContent = `${files.length} arquivo(s) em ${movimentacoes} movimentação(ões).`;
      movs.classList.toggle("ppd-alerta", naoAbriram.length > 0);
      if (naoAbriram.length) movs.textContent += ` ${naoAbriram.length} não abriram (mov. ${naoAbriram.slice(0, 8).join(", ")}${naoAbriram.length > 8 ? "…" : ""}).`;
      $("#projudi-pdf-revisar").textContent = "Revisar de novo";
      desenharFiltro();
      desenharFaltam();
    }
    function desenharFaltam() {
      const faltam = inventario ? inventario.files.filter((f) => { const s = situacao.get(f.idArquivo); return s && !s.ok && !s.avulso; }) : [];
      const ul = faltamBox.querySelector("ul");
      ul.innerHTML = "";
      faltamBox.hidden = !faltam.length;
      if (!faltam.length) return;
      faltamBox.querySelector("summary").textContent = `Faltaram ${faltam.length} arquivo(s) — ver quais`;
      for (const f of faltam.slice(0, 200)) {
        const li = el("li");
        li.append(el("span", "ppd-tag ppd-tag-" + f.formato, FORMATOS[f.formato]), el("b", null, `Mov. ${f.mov || "?"}`), document.createTextNode(" " + f.name));
        const erro = situacao.get(f.idArquivo)?.erro;
        if (erro) li.append(el("small", null, erro));
        ul.append(li);
      }
    }
    async function revisar() {
      ocupado = true; setBusy(true);
      box.classList.add("ppd-lendo");
      try {
        await inventariar(progresso);
        desenharRevisao();
        const { files, naoAbriram } = inventario;
        const n = (f) => files.filter((x) => x.formato === f).length;
        setStatus(`Revisão: ${n("pdf")} PDF, ${n("html")} HTML` + (n("outro") ? `, ${n("outro")} outro(s)` : "") + "." +
          (naoAbriram.length ? ` Atenção: ${naoAbriram.length} movimentação(ões) não abriram; clique em "Revisar de novo".` : ""), naoAbriram.length ? "alerta" : "");
      } finally {
        box.classList.remove("ppd-lendo");
        ocupado = false; setBusy(false); fimBarra();
      }
    }
    $("#projudi-pdf-revisar").onclick = () => { if (!ocupado) revisar(); };

    // ---------- Assinatura ----------
    const licInfo = $("#projudi-pdf-lic-info");
    const licForm = $("#projudi-pdf-lic-form");
    const licEmail = $("#projudi-pdf-email");
    const licBox = $("#projudi-pdf-licbox");
    const licResumo = $("#projudi-pdf-lic-resumo");
    const assinar = $("#projudi-pdf-assinar");
    const fmt = (d) => (d ? d.split("-").reverse().join("/") : "");
    let licenciado = false;
    let demoRestantes = 0;
    let verificando = true;

    function desenharBotao() {
      const n = inventario ? inventario.files.filter(FILTROS[filtro].aceita).length : null;
      const qual = filtro === "pdf" ? "PDFs" : filtro === "html" ? "HTML" : "tudo";
      if (!licenciado && demoRestantes > 0) btn.textContent = `⬇ Teste grátis: baixar ${demoRestantes} arquivo(s) (ZIP)`;
      else btn.textContent = `⬇ Baixar ${qual} (ZIP)` + (n != null ? ` · ${n}` : "");
    }
    function setBusy(busy) {
      btn.disabled = busy || verificando || !(licenciado || demoRestantes > 0);
      sendBtn.disabled = busy || verificando || !licenciado;
      $("#projudi-pdf-refazer").disabled = busy;
      $("#projudi-pdf-revisar").disabled = busy;
      filtroBts.forEach((b) => (b.disabled = busy));
      box.classList.toggle("ppd-ocupado", busy);
    }

    // Botões dos planos (Mercado Pago). O pagamento abre numa aba nova; a liberação é automática.
    function desenharPlanos(lic) {
      assinar.innerHTML = "";
      const nota = el("div", null, lic.assinar || "");
      const linha = el("div", "projudi-pdf-planos");
      for (const pl of lic.planos || []) {
        const b = el("button");
        b.type = "button";
        b.append(el("b", null, pl.nome), el("span", null, pl.preco));
        b.onclick = async () => {
          const email = licEmail.value.trim();
          if (!email) { licInfo.textContent = "Escreva o seu e-mail para assinar."; licEmail.focus(); return; }
          b.disabled = true;
          licInfo.textContent = "Abrindo o pagamento no Mercado Pago…";
          const r = await request({ kind: "checkout", plano: pl.id, email }, 30000);
          b.disabled = false;
          licInfo.textContent = r.ok
            ? "Conclua o pagamento na aba do Mercado Pago. Depois clique em Ativar aqui."
            : (r.erro || "Não foi possível abrir o pagamento.");
        };
        linha.appendChild(b);
      }
      assinar.append(linha, nota);
    }

    function showLicense(lic) {
      verificando = false;
      licenciado = !!lic.ativo;
      demoRestantes = licenciado ? 0 : Math.max(0, Number(lic.demoRestantes) || 0);
      sendBtn.title = licenciado ? "" : "Envio ao Gerenciador de Perícia: só para assinantes.";
      desenharBotao();
      setBusy(ocupado);
      desenharPlanos(lic);
      box.classList.toggle("ppd-assinante", licenciado);
      if (licenciado && lic.modoTeste) {
        licInfo.textContent = "Modo de teste: assinatura ainda não configurada.";
        licResumo.textContent = "Modo de teste";
        licForm.hidden = true; assinar.hidden = true; licBox.open = false;
      } else if (licenciado) {
        licInfo.innerHTML = "";
        licInfo.append(`Assinante: ${lic.email}` + (lic.validade ? ` · válida até ${fmt(lic.validade)} · ` : " · "));
        const trocar = el("a", null, "trocar e-mail");
        trocar.href = "#";
        trocar.onclick = (e) => { e.preventDefault(); licForm.hidden = false; licEmail.value = lic.email || ""; licEmail.focus(); };
        licInfo.append(trocar);
        licResumo.textContent = `✓ Assinante · ${lic.email}`;
        licForm.hidden = true; assinar.hidden = true; licBox.open = false;
      } else {
        const limite = lic.demoLimite || 3;
        let texto = lic.motivo || "Assinatura necessária.";
        if (!lic.email) texto = `Teste grátis: informe o seu e-mail e baixe até ${limite} arquivos sem assinar.`;
        else if (lic.emailInvalido) texto = lic.motivo;
        else if (demoRestantes > 0) texto += ` Teste grátis: ainda pode baixar ${demoRestantes} de ${limite} arquivo(s).`;
        else texto += ` O teste grátis (${limite} arquivos) já foi usado; assine para baixar tudo.`;
        licInfo.textContent = texto;
        licResumo.textContent = demoRestantes > 0 ? `Teste grátis · ${demoRestantes} arquivo(s)` : "Assinatura";
        licForm.hidden = false; assinar.hidden = false; licBox.open = true;
        if (lic.email && !licEmail.value) licEmail.value = lic.email;
      }
    }

    licForm.onsubmit = async (e) => {
      e.preventDefault();
      licInfo.textContent = "Verificando assinatura…";
      showLicense(await request({ kind: "license", email: licEmail.value }, 30000));
    };

    setBusy(true);
    licInfo.textContent = "Verificando assinatura…";
    request({ kind: "license" }, 30000).then(showLicense);

    // ---------- ZIP ----------
    async function baixar(lista, rotulo) {
      ocupado = true; setBusy(true); faltamBox.open = false;
      try {
        const files = lista || (await inventariar(progresso), desenharRevisao(), inventario.files.filter(FILTROS[filtro].aceita));
        const proc = inventario ? inventario.proc : sanitize(numeroProcesso());
        if (!files.length) {
          setStatus(filtro === "html" ? "Nenhum documento HTML neste processo." : filtro === "pdf" ? "Nenhum PDF encontrado neste processo." : "Nenhum arquivo encontrado neste processo.", "alerta");
          return;
        }
        onProgress = progresso;
        barraIndefinida();
        setStatus(`Preparando ${files.length} arquivo(s)…`);
        const sufixo = rotulo || (filtro === "pdf" ? "_PDF" : filtro === "html" ? "_HTML" : "");
        let res = await request({ kind: "zip", files: files.map(paraZip), zipFilename: `PROJUDI_${proc}${sufixo}.zip`, folder: `PROJUDI/${proc}` }, 60000);
        if (res.license) { showLicense(res.license); setStatus(""); return; }
        const demo = res.demo || null;
        if (res.ok && res.iniciado) res = { ...(await esperarZip(res.jobId)), demo };
        for (const r of res.resultados || []) situacao.set(String(r.id), { ok: r.ok, avulso: r.avulso, erro: r.erro });
        desenharRevisao();
        if (!res.ok && res.error && !res.avulsos) { setStatus("Erro: " + res.error, "erro"); return; }
        const mb = ((res.bytes || 0) / 1048576).toFixed(1);
        let txt = !res.ok ? "Não foi possível montar o ZIP."
          : res.partes > 1 ? `Pronto: ${res.count} arquivo(s) (${mb} MB) em ${res.partes} ZIPs (…_parte1 a …_parte${res.partes}) na pasta Downloads/PROJUDI/${proc}.`
          : `Pronto: PROJUDI_${proc}${sufixo}.zip com ${res.count} arquivo(s) (${mb} MB) na pasta Downloads.`;
        if (res.avulsos) txt += ` ${res.avulsos} PDF(s) baixado(s) avulso(s) em Downloads/PROJUDI/${proc}.`;
        const faltaram = (res.resultados || []).filter((r) => !r.ok && !r.avulso).length;
        if (faltaram) txt += ` ${faltaram} faltaram (veja a lista abaixo e o LEIA-ME_FALHAS.txt no ZIP).`;
        if (res.demo) {
          txt += ` Teste grátis: ${res.demo.arquivos} de ${res.demo.total} arquivo(s) deste processo.` +
            (res.demo.restantes ? ` Ainda restam ${res.demo.restantes} no teste.` : " O teste acabou: assine para baixar o processo inteiro.");
          request({ kind: "license" }, 30000).then(showLicense);
        }
        setStatus(txt, faltaram ? "alerta" : res.ok ? "ok" : "erro");
        if (faltaram) faltamBox.open = true;
        else if (res.ok) { box.classList.add("ppd-sucesso"); setTimeout(() => box.classList.remove("ppd-sucesso"), 1600); }
      } catch (e) {
        setStatus("Erro: " + (e && e.message ? e.message : e), "erro");
      } finally {
        onProgress = null;
        ocupado = false; setBusy(false); fimBarra();
      }
    }
    btn.onclick = () => baixar(null);
    $("#projudi-pdf-refazer").onclick = () => {
      const faltam = inventario ? inventario.files.filter((f) => { const s = situacao.get(f.idArquivo); return s && !s.ok && !s.avulso; }) : [];
      if (faltam.length) baixar(faltam, "_faltantes");
    };

    // Envia a lista ao Gerenciador de Perícia. pedidoId vem preenchido quando o próprio site pediu os autos.
    async function enviarLista(pedidoId) {
      ocupado = true; setBusy(true);
      try {
        await inventariar(progresso);
        desenharRevisao();
        const files = inventario.files.filter(FILTROS[filtro].aceita).map(paraZip);
        const proc = inventario.proc;
        if (!files.length) { setStatus("Nenhum arquivo deste tipo neste processo.", "alerta"); return; }
        onProgress = progresso;
        barraIndefinida();
        setStatus(`Lendo ${files.length} arquivo(s)…`);
        const res = await request({ kind: "lista", files, proc, capa: lerCapa(), pedidoId }, 60000);
        if (res.license) { showLicense(res.license); setStatus(""); return; }
        if (!res.ok) { setStatus("Erro: " + (res.error || "não foi possível enviar."), "erro"); return; }
        if (res.oferta) {
          setStatus(`${res.total} arquivo(s) prontos. Escolha a perícia na aba do Gerenciador de Perícia` + (res.abaNova ? " que acabou de abrir." : "."));
          return; // o progresso do envio continua chegando por onProgress
        } else if (!res.total) {
          setStatus("A perícia já tem todos os arquivos deste processo.", "ok");
        } else {
          setStatus(`Enviando ${res.total} arquivo(s) novo(s) ao Gerenciador de Perícia` + (res.pulados ? ` (${res.pulados} já estavam lá)` : "") + "…");
          return; // o progresso continua chegando por onProgress
        }
        onProgress = null;
      } catch (e) {
        setStatus("Erro: " + (e && e.message ? e.message : e), "erro");
        onProgress = null;
      } finally {
        ocupado = false; setBusy(false);
      }
    }
    sendBtn.onclick = () => enviarLista(null);

    desenharFiltro();

    // Aba aberta pela extensão a pedido do Gerenciador de Perícia: começa sozinha se for o processo certo.
    request({ kind: "tarefa" }, 15000).then((res) => {
      const ped = res && res.pedido;
      if (!ped) return;
      box.classList.remove("ppd-mini");
      const aqui = numeroProcesso().replace(/\D/g, "");
      if (aqui !== String(ped.numero).replace(/\D/g, "")) {
        setStatus(`O Gerenciador de Perícia pediu o processo ${ped.numero}; esta tela é de outro.`, "alerta");
        return;
      }
      setStatus("Pedido do Gerenciador de Perícia: lendo os arquivos do processo…");
      let voltas = 0; // espera a verificação da assinatura (até ~15 s)
      const esperar = () => {
        if (licenciado) enviarLista(ped.id);
        else if (++voltas < 50) setTimeout(esperar, 300);
        else setStatus("Ative a assinatura da extensão para continuar o pedido do Gerenciador de Perícia.", "alerta");
      };
      esperar();
    });
  }

  function init() {
    if (document.getElementById("projudi-pdf-box")) return;
    if (document.querySelector(TOGGLE_SEL)) buildUI();
  }

  init();
  // A página pode carregar a lista de movimentações depois; observa por alguns segundos.
  const obs = new MutationObserver(init);
  obs.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(() => obs.disconnect(), 15000);
})();
