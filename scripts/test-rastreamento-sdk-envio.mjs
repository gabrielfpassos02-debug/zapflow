/**
 * O SDK instalado no site do cliente (outra origem) precisa mandar os eventos sem credenciais.
 * O sendBeacon sempre manda credenciais; num POST JSON entre origens o navegador faz preflight e
 * exige Access-Control-Allow-Credentials, que o /t/collect (com razão) não devolve. O Chrome então
 * descarta o envio em silêncio, e o sendBeacon já tinha respondido "true", então o fetch nunca rodava.
 *
 * Este teste roda o SDK de verdade num "navegador" simulado e confere o transporte de cada envio.
 *   node scripts/test-rastreamento-sdk-envio.mjs
 */
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { startTestServer } from './lib/servidor-de-teste.mjs';

const { api, base, stop } = await startTestServer();

// Executa o SDK numa página com a origem informada e registra o que ele tenta enviar.
async function rodarSdk(sdkUrl, paginaUrl, encaminharPara) {
  const fonte = await (await fetch(sdkUrl)).text();
  const pagina = new URL(paginaUrl);
  const beacons = [];
  const fetches = [];
  const memoria = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
  const window = {
    location: { href: pagina.href, origin: pagina.origin, pathname: pagina.pathname, search: pagina.search },
  };
  const ctx = {
    window,
    document: { referrer: '', addEventListener() {} },
    navigator: { sendBeacon: (url, dados) => { beacons.push({ url, dados }); return true; } }, // o navegador "aceita" e depois descarta
    fetch: (url, opcoes) => {
      fetches.push({ url, opcoes });
      // reenvia ao servidor como o navegador faria, com a origem da página
      return encaminharPara(url, opcoes, pagina.origin);
    },
    localStorage: memoria(), sessionStorage: memoria(),
    Blob, URL, URLSearchParams, JSON, Math, Date, Object, String,
  };
  vm.runInNewContext(fonte, ctx); // o site foi cadastrado sem exigir consentimento
  await new Promise((r) => setTimeout(r, 300));
  return { beacons, fetches, sdk: window.ZapFlowTrack };
}

const encaminhar = (url, opcoes, origem) =>
  fetch(url, { method: opcoes.method, headers: { ...opcoes.headers, Origin: origem }, body: opcoes.body });

try {
  const r = await api('/api/tracking/v3/sites', {
    method: 'POST',
    body: { name: 'Loja', domain: 'loja.com.br', allowed_origins: 'https://loja.com.br', consent_mode: false },
  });
  assert.equal(r.status, 201, r.text);
  const key = r.json.site.public_key;

  // 1. Site do cliente, outra origem: nada de sendBeacon, só fetch sem credenciais.
  const fora = await rodarSdk(`${base}/t/sdk.js?key=${key}`, 'https://loja.com.br/agendar?utm_source=instagram', encaminhar);
  assert.equal(fora.beacons.length, 0, 'entre origens o SDK não pode usar sendBeacon (vai com credenciais e o navegador descarta)');
  assert.ok(fora.fetches.length >= 2, 'session_started e page_view saem por fetch');
  for (const f of fora.fetches) {
    assert.equal(f.opcoes.credentials, 'omit', 'fetch entre origens sem credenciais');
    assert.equal(f.opcoes.keepalive, true, 'keepalive para não perder evento ao sair da página');
  }

  // 2. Os eventos chegam de fato ao servidor.
  fora.sdk.identify({ name: 'Cliente do Site', phone: '5531999990002' });
  await new Promise((res) => setTimeout(res, 300));
  const eventos = await api('/api/tracking/v3/events/recent');
  assert.equal(eventos.status, 200, eventos.text);
  const nomes = JSON.stringify(eventos.json);
  assert.ok(nomes.includes('lead_identified') && nomes.includes('page_view'), 'eventos chegaram ao servidor');

  // 3. SDK servido pela mesma origem da página: o sendBeacon continua valendo (sem preflight, sem problema).
  const dentro = await rodarSdk(`${base}/t/sdk.js?key=${key}`, `${base}/pagina`, encaminhar);
  assert.ok(dentro.beacons.length >= 1, 'na mesma origem o sendBeacon continua sendo usado');

  console.log('✅ SDK manda eventos sem credenciais no site do cliente e com sendBeacon na mesma origem.');
} finally {
  stop();
}
