// Teste do painel da extensão num processo grande: revisão (quantos PDF/HTML há e quantos foram baixados),
// filtros Tudo / Só PDF / Só HTML, HTML assinado (.p7s), lista que chega em duas levas, movimentação lenta,
// HTML que volta como tela de login (tem de aparecer como "faltou") e ZIP em partes.
const path = require("path");
const os = require("os");
const fs = require("fs");
const { execSync } = require("child_process");
let chromium;
try { ({ chromium } = require("playwright")); } catch (e) { ({ chromium } = require("/opt/npm-tools/node_modules/playwright")); }
const EXT = path.join(__dirname, "..", "extensao-projudi");
const SAIDA = path.join(__dirname, ".saida");
const FOTOS = process.env.PF_FOTOS || SAIDA;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = [];
const check = (n, ok, x) => { res.push(ok); console.log(ok ? "  ✔" : "  ✘", n, x || ""); };

(async () => {
  fs.mkdirSync(SAIDA, { recursive: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-painel-"));
  const ctx = await chromium.launchPersistentContext(dir, {
    channel: "chromium", headless: true, ignoreHTTPSErrors: true, acceptDownloads: true,
    viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2,
    env: { ...process.env, HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "" },
    args: ["--no-proxy-server", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--ignore-certificate-errors",
      "--host-resolver-rules=MAP projudi.tjgo.jus.br 127.0.0.1:8443, MAP script.google.com 127.0.0.1:8443, MAP * ~NOTFOUND"]
  });
  const erros = [];
  let sw = ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js"));
  while (!sw) { const w = await ctx.waitForEvent("serviceworker", { timeout: 10000 }); if (w.url().endsWith("/background.js")) sw = w; }
  for (let i = 0; i < 40 && !(await sw.evaluate(() => !!(self.chrome && chrome.storage && chrome.storage.local)).catch(() => false)); i++) {
    await sleep(250); sw = ctx.serviceWorkers().find((w) => w.url().endsWith("/background.js")) || sw;
  }
  await sw.evaluate(() => chrome.storage.local.set({ email: "teste@gmail.com" }));
  await ctx.addCookies([{ name: "sess", value: "1", domain: "projudi.tjgo.jus.br", path: "/", secure: true }]);

  const pj = await ctx.newPage();
  pj.on("pageerror", (e) => erros.push(e.message));
  await pj.goto("https://projudi.tjgo.jus.br/Processo?Id=88");
  await pj.waitForSelector("#projudi-pdf-box.ppd-entrou", { timeout: 15000 });
  await pj.waitForSelector("#projudi-pdf-btn:not([disabled])", { timeout: 15000 });
  await sleep(400);
  const foto = (n) => pj.locator("#projudi-pdf-box").screenshot({ path: path.join(FOTOS, `painel-${n}.png`) });
  await foto("1-inicio");

  console.log("\n1) Revisão do processo");
  const t0 = Date.now();
  await pj.click("#projudi-pdf-revisar");
  await sleep(1500);
  await foto("2-revisando");
  await pj.waitForFunction(() => /Revisão:/.test(document.querySelector("#projudi-pdf-status").textContent), null, { timeout: 90000 });
  await sleep(700);
  const cards = await pj.$$eval(".ppd-card", (cs) => Object.fromEntries(cs.map((c) => [c.dataset.f, c.querySelector(".ppd-num").textContent])));
  check("conta 42 PDF, 3 HTML e 1 outro (lista de 40 arquivos que chegou em duas levas e movimentação lenta incluídas)",
    cards.pdf === "42" && cards.html === "3" && cards.outro === "1", JSON.stringify(cards) + ` em ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  check("todas as 7 movimentações abriram", /7 movimentação/.test(await pj.textContent("#projudi-pdf-movs")) && !/não abriram/.test(await pj.textContent("#projudi-pdf-movs")), await pj.textContent("#projudi-pdf-movs"));
  const filtros = await pj.$$eval("#projudi-pdf-filtro button", (bs) => bs.map((b) => b.textContent));
  check("filtros mostram quantos arquivos cada um baixa", filtros.join("|") === "Tudo · 46|Só PDF · 42|Só HTML · 3", filtros.join("|"));
  await foto("3-revisado");

  console.log("\n2) Só HTML");
  await pj.click('#projudi-pdf-filtro button[data-f="html"]');
  check("botão principal diz o que vai baixar", /Baixar HTML \(ZIP\) · 3/.test(await pj.textContent("#projudi-pdf-btn")), await pj.textContent("#projudi-pdf-btn"));
  await pj.click("#projudi-pdf-btn");
  await pj.waitForFunction(() => /Pronto:|Erro/.test(document.querySelector("#projudi-pdf-status").textContent), null, { timeout: 90000 });
  await sleep(700);
  const st = await pj.textContent("#projudi-pdf-status");
  check("ZIP só com HTML: 2 baixados, 1 faltou", /Pronto: PROJUDI_.*_HTML\.zip com 2 arquivo/.test(st) && /1 faltaram/.test(st), st);
  check("cartão HTML mostra 2 de 3 baixados", /2 de 3 baixados/.test(await pj.textContent('.ppd-card[data-f="html"] .ppd-sub')), await pj.textContent('.ppd-card[data-f="html"] .ppd-sub'));
  const faltou = await pj.textContent("#projudi-pdf-faltam");
  check("lista o que faltou, com o motivo", /Faltaram 1/.test(faltou) && /saneamento\.html/.test(faltou) && /login/.test(faltou), faltou.replace(/\s+/g, " ").slice(0, 160));
  await foto("4-so-html");

  // o Playwright guarda os downloads com nomes aleatórios: os ZIPs são reconhecidos pela ordem e pelo conteúdo
  const baixados = async () => (await sw.evaluate(() => new Promise((r) => chrome.downloads.search({ orderBy: ["startTime"] }, (l) => r(l.map((d) => ({ f: d.filename, st: d.state, url: d.url }))))))).filter((d) => d.st === "complete" && /^blob:/.test(d.url));
  for (let i = 0; i < 40 && !(await baixados()).length; i++) await sleep(250);
  const zipHtml = (await baixados()).slice(-1)[0];
  if (zipHtml) {
    const lista = execSync(`unzip -Z1 "${zipHtml.f}"`).toString();
    const desp = execSync(`unzip -p "${zipHtml.f}" "*despacho.html"`).toString("latin1");
    check("HTML assinado sai como página de verdade (sem a assinatura .p7s)", /DESPACHO/.test(desp) && /^<meta charset=/.test(desp) && !/\.p7s/.test(lista), desp.slice(0, 60));
    check("ZIP traz INDICE.csv e LEIA-ME_FALHAS.txt", /INDICE\.csv/.test(lista) && /LEIA-ME_FALHAS\.txt/.test(lista), lista.replace(/\n/g, " | "));
  } else check("ZIP de HTML encontrado nos downloads", false, JSON.stringify(await baixados()));

  console.log("\n3) Tudo, em partes (teste com partes de 10 arquivos)");
  await sw.evaluate(() => chrome.storage.local.set({ "teste.zipParteArquivos": 10 }));
  await pj.click('#projudi-pdf-filtro button[data-f="tudo"]');
  await pj.click("#projudi-pdf-btn");
  await sleep(2500);
  await foto("5-baixando");
  await pj.waitForFunction(() => /Pronto:|Erro/.test(document.querySelector("#projudi-pdf-status").textContent), null, { timeout: 120000 });
  await sleep(700);
  const st2 = await pj.textContent("#projudi-pdf-status");
  check("processo inteiro em 5 ZIPs, 45 arquivos (só o HTML da sessão caída faltou)", /45 arquivo.*em 5 ZIPs/.test(st2), st2);
  for (let i = 0; i < 40 && (await baixados()).length < 6; i++) await sleep(250);
  const partes = (await baixados()).slice(1);
  let total = 0;
  for (const p of partes) total += execSync(`unzip -Z1 "${p.f}"`).toString().trim().split("\n").filter((n) => !/INDICE\.csv|LEIA-ME/.test(n)).length;
  check("as 5 partes juntas têm os 45 arquivos", partes.length === 5 && total === 45, `${partes.length} partes, ${total} arquivos`);
  const cards2 = await pj.$$eval(".ppd-card .ppd-sub", (s) => s.map((x) => x.textContent));
  check("cartões: PDF 42 de 42, HTML 2 de 3, outros 1 de 1", cards2.join("|") === "42 de 42 baixados|2 de 3 baixados|1 de 1 baixados", cards2.join("|"));
  await foto("6-tudo");

  console.log("\n4) Minimizar");
  await pj.click("#projudi-pdf-min");
  await sleep(400);
  check("minimiza para uma pílula", await pj.$eval("#projudi-pdf-box", (b) => b.classList.contains("ppd-mini") && b.offsetWidth < 260), String(await pj.$eval("#projudi-pdf-box", (b) => b.offsetWidth)));
  await foto("7-minimizado");
  await pj.click("#projudi-pdf-box .ppd-titulo");
  await sleep(300);
  check("volta ao clicar", await pj.$eval("#projudi-pdf-box", (b) => !b.classList.contains("ppd-mini")));

  check("sem erros de JavaScript", erros.length === 0, erros.slice(0, 3).join(" | "));
  await ctx.close();
  console.log(`\n${res.filter(Boolean).length}/${res.length} verificações passaram`);
  process.exit(res.every(Boolean) ? 0 : 1);
})().catch((e) => { console.error("ERRO NO TESTE:", e); process.exit(2); });
