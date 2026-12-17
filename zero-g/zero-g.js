// Turns the visible page into a physics world, then puts it back.
const $ = s => document.querySelector(s);
const btn = $('#zg'), hud = $('#hud'), cv = $('#world'), page = $('#page');
const out = { n: $('#hn'), ms: $('#hm'), fps: $('#hf') };
const slider = $('#balls'), gbtn = $('#grav');
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const coarse = matchMedia('(pointer: coarse)').matches;
const MAX = coarse ? 1500 : 5000;
let gl, prog, tex, inst, worker, ready, mode = 'page';
let pieces = [], size = [], uv = [], tone = [], radii = [], pos = null, data = null, atlas = 1;
let vw = 0, vh = 0, dpr = 1, frames = 0, t0 = 0, stepMs = 0, homeAt = 0, from = null;

/* ---------- physics worker ---------- */
function load() {
  return ready ||= new Promise((ok, no) => {
    worker = new Worker(new URL('./worker.js', import.meta.url));
    worker.onerror = () => no(new Error('worker'));
    worker.onmessage = ({ data: m }) => {
      if (m.t === 'ready') ok();
      else if (m.t === 'fail') no(new Error(m.e));
      else if (m.t === 'f') {
        if (mode === 'on') { if (pos) worker.postMessage({ t: 'back', a: pos }, [pos.buffer]); pos = m.a; stepMs = m.ms; }
      }
    };
    worker.postMessage({ t: 'boot', url: new URL('./rapier.wasm', import.meta.url).href });
  }).catch(e => { worker?.terminate(); ready = null; throw e; });
}
const send = (t, m = {}) => worker.postMessage({ t, ...m });

/* ---------- cut the page into pieces ---------- */
function collect() {
  const list = [], walk = document.createTreeWalker(page, NodeFilter.SHOW_TEXT), r = document.createRange();
  const inView = b => b.width > 1 && b.top >= 0 && b.left >= 0 && b.bottom <= vh && b.right <= vw;
  for (let n; (n = walk.nextNode());) {
    const el = n.parentElement;
    if (!n.data.trim() || el.closest('button,.tag')) continue;
    const cs = getComputedStyle(el), perChar = !!el.closest('h1');
    for (const m of n.data.matchAll(perChar ? /\S/gu : /\S+/gu)) {
      r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
      const rects = r.getClientRects();
      // A word wrapped over two lines is cut into characters.
      const parts = rects.length > 1 ? [...m[0]].map((c, i, a) => [c, m.index + a.slice(0, i).join('').length]) : [[m[0], m.index]];
      for (const [s, at] of parts) {
        r.setStart(n, at); r.setEnd(n, at + s.length);
        const b = r.getBoundingClientRect();
        if (inView(b)) list.push({ s, b, font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`, fs: parseFloat(cs.fontSize), ls: cs.letterSpacing, color: cs.color, shape: 0 });
      }
    }
  }
  for (const el of page.querySelectorAll('.tag')) {
    const b = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (inView(b)) list.push({ s: el.textContent, b, font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`, fs: parseFloat(cs.fontSize), ls: cs.letterSpacing, color: cs.color, line: cs.borderTopColor, shape: 1 });
  }
  return list;
}

/* Draw every piece once into a texture; the GPU moves the quads. */
function buildAtlas() {
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const pad = 2, w = atlas = 2048;
  let x = 40, y = pad, row = 36; // first 36px cell holds the ball sprite
  const at = pieces.map(p => {
    const pw = Math.ceil(p.b.width * dpr) + pad * 2, ph = Math.ceil(p.b.height * dpr) + pad * 2;
    if (x + pw > w) { x = pad; y += row + pad; row = 0; }
    const o = [x, y, pw, ph]; x += pw + pad; row = Math.max(row, ph); return o;
  });
  c.width = c.height = w;
  g.fillStyle = '#fff'; g.beginPath(); g.arc(18, 18, 16, 0, 7); g.fill();
  g.textBaseline = 'alphabetic';
  pieces.forEach((p, i) => {
    const [ax, ay] = at[i];
    g.save(); g.translate(ax + pad, ay + pad); g.scale(dpr, dpr);
    if (p.shape) { g.strokeStyle = p.line; g.lineWidth = 1; g.beginPath(); g.roundRect(.5, .5, p.b.width - 1, p.b.height - 1, p.b.height / 2); g.stroke(); }
    g.font = p.font; g.fillStyle = p.color;
    if ('letterSpacing' in g) g.letterSpacing = p.ls === 'normal' ? '0px' : p.ls;
    const m = g.measureText(p.s), base = (p.b.height + m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2;
    g.fillText(p.s, p.shape ? (p.b.width - m.width) / 2 : 0, base);
    g.restore();
  });
  size = []; uv = []; tone = [];
  pieces.forEach((p, i) => {
    const [ax, ay, pw, ph] = at[i];
    size.push(pw / dpr, ph / dpr); uv.push(ax / w, ay / w, pw / w, ph / w); tone.push(1);
  });
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
  for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR);
}

/* ---------- renderer: one instanced draw call ---------- */
function initGL() {
  gl = cv.getContext('webgl2', { alpha: true, antialias: false });
  if (!gl) throw new Error('webgl2');
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
  prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, `#version 300 es
    layout(location=0) in vec3 p; layout(location=1) in vec2 s; layout(location=2) in vec4 u; layout(location=3) in float t;
    uniform vec2 v; out vec2 uv; out float tone;
    void main(){ vec2 q=vec2(gl_VertexID&1,gl_VertexID>>1); vec2 d=(q-.5)*s; float c=cos(p.z),n=sin(p.z);
      vec2 w=p.xy+vec2(d.x*c-d.y*n,d.x*n+d.y*c); gl_Position=vec4(w/v*vec2(2,-2)+vec2(-1,1),0,1); uv=u.xy+q*u.zw; tone=t; }`));
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, `#version 300 es
    precision mediump float; in vec2 uv; in float tone; uniform sampler2D a; out vec4 o;
    void main(){ o=texture(a,uv)*tone; }`));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  tex = gl.createTexture(); inst = gl.createBuffer();
  gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
}
function fit() {
  vw = document.documentElement.clientWidth; vh = innerHeight - hud.offsetHeight; dpr = Math.min(devicePixelRatio || 1, 2);
  cv.style.height = vh + 'px'; cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
}
function paint(n) {
  const F = 10;
  if (!data || data.length < n * F) data = new Float32Array(Math.max(n, 512) * F * 2);
  for (let i = 0, o = 0; i < n; i++, o += F) {
    data[o] = pos[i * 3]; data[o + 1] = pos[i * 3 + 1]; data[o + 2] = pos[i * 3 + 2];
    data[o + 3] = size[i * 2]; data[o + 4] = size[i * 2 + 1];
    data[o + 5] = uv[i * 4]; data[o + 6] = uv[i * 4 + 1]; data[o + 7] = uv[i * 4 + 2]; data[o + 8] = uv[i * 4 + 3];
    data[o + 9] = tone[i];
  }
  gl.viewport(0, 0, cv.width, cv.height); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.useProgram(prog); gl.uniform2f(gl.getUniformLocation(prog, 'v'), vw, vh);
  gl.bindBuffer(gl.ARRAY_BUFFER, inst);
  gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, n * F), gl.DYNAMIC_DRAW);
  [[0, 3, 0], [1, 2, 3], [2, 4, 5], [3, 1, 9]].forEach(([l, c, off]) => {
    gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, c, gl.FLOAT, false, F * 4, off * 4); gl.vertexAttribDivisor(l, 1);
  });
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
}

const ease = t => 1 - Math.pow(1 - t, 4);
function frame(now) {
  if (mode === 'page') return;
  if (mode === 'home') {
    const k = calm ? 1 : Math.min(1, (now - homeAt) / 900), e = ease(k);
    pieces.forEach((p, i) => {
      const x = p.b.left + p.b.width / 2, y = p.b.top + p.b.height / 2, o = i * 3;
      const a = Math.atan2(Math.sin(from[o + 2]), Math.cos(from[o + 2]));
      pos[o] = from[o] + (x - from[o]) * e; pos[o + 1] = from[o + 1] + (y - from[o + 1]) * e; pos[o + 2] = a * (1 - e);
    });
    paint(pieces.length);
    if (k === 1) return finish();
  } else if (pos) paint(Math.min(pos.length / 3, tone.length));
  frames++;
  if (now - t0 > 400) {
    out.fps.textContent = Math.round(frames * 1000 / (now - t0)); out.ms.textContent = stepMs.toFixed(2);
    if (pos) out.n.textContent = (pos.length / 3).toLocaleString();
    frames = 0; t0 = now;
  }
  requestAnimationFrame(frame);
}

/* ---------- in and out ---------- */
async function enter() {
  if (mode !== 'page') return;
  mode = 'loading'; btn.disabled = true; btn.textContent = '불러오는 중…';
  try {
    if (!gl) initGL();
    await Promise.all([load(), document.fonts?.ready]);
  } catch (e) {
    console.error(e); mode = 'page'; btn.disabled = false; btn.textContent = '이 브라우저에서는 실행할 수 없습니다'; return;
  }
  btn.disabled = false; btn.textContent = '중력 끄기';
  scrollTo(0, 0);
  document.documentElement.classList.add('zg');
  hud.hidden = false; fit();
  pieces = collect(); buildAtlas();
  pos = new Float32Array(pieces.length * 3);
  pieces.forEach((p, i) => { pos[i * 3] = p.b.left + p.b.width / 2; pos[i * 3 + 1] = p.b.top + p.b.height / 2; });
  slider.max = MAX; slider.value = 0; radii = []; gbtn.setAttribute('aria-pressed', 'false'); gbtn.textContent = '중력 켜기';
  mode = 'on'; cv.hidden = false; page.inert = true;
  send('start', { w: vw, h: vh, pieces: pieces.map((p, i) => [pos[i * 3], pos[i * 3 + 1], p.b.width / 2, Math.max(2, Math.min(p.b.height, p.fs * (p.shape ? 9 : 1)) / 2)]) });
  t0 = performance.now(); frames = 0;
  requestAnimationFrame(frame); gbtn.focus({ preventScroll: true });
}
function leave() {
  if (mode !== 'on') return;
  send('drop'); send('stop');
  from = pos.slice(0, pieces.length * 3); pos = from.slice();
  mode = 'home'; homeAt = performance.now();
}
function finish() {
  mode = 'page'; cv.hidden = hud.hidden = true; page.inert = false;
  document.documentElement.classList.remove('zg'); btn.focus({ preventScroll: true });
}
function balls(n) {
  const k = pieces.length;
  while (radii.length < n) radii.push(2 + Math.random() * Math.random() * (coarse ? 5 : 7));
  size.length = k * 2; uv.length = k * 4; tone.length = k;
  for (let i = 0; i < n; i++) { const d = radii[i] * 36 / 16; size.push(d, d); uv.push(0, 0, 36 / atlas, 36 / atlas); tone.push(.3 + (i * 37 % 60) / 100); }
  send('count', { base: k, n, r: radii });
}

/* ---------- input ---------- */
const hit = (x, y) => {
  if (!pos) return -1;
  for (let i = pos.length / 3 - 1; i >= 0; i--) {
    const dx = x - pos[i * 3], dy = y - pos[i * 3 + 1], a = -pos[i * 3 + 2], g = coarse ? 10 : 3;
    if (Math.abs(dx * Math.cos(a) - dy * Math.sin(a)) < size[i * 2] / 2 + g && Math.abs(dx * Math.sin(a) + dy * Math.cos(a)) < size[i * 2 + 1] / 2 + g) return i;
  }
  return -1;
};
let held = false;
cv.addEventListener('pointerdown', e => {
  if (mode !== 'on') return;
  const i = hit(e.clientX, e.clientY);
  if (i < 0) return send('blast', { x: e.clientX, y: e.clientY });
  held = true; cv.setPointerCapture(e.pointerId); send('grab', { i, x: e.clientX, y: e.clientY });
});
cv.addEventListener('pointermove', e => {
  if (held) send('move', { x: e.clientX, y: e.clientY });
  else if (e.pointerType === 'mouse') cv.style.cursor = hit(e.clientX, e.clientY) < 0 ? 'crosshair' : 'grab';
});
for (const t of ['pointerup', 'pointercancel']) cv.addEventListener(t, () => { if (held) { held = false; if (mode === 'on') send('drop'); } });
btn.addEventListener('click', enter);
btn.addEventListener('pointerenter', () => load().catch(() => {}), { once: true });
$('#back').addEventListener('click', leave);
addEventListener('keydown', e => { if (e.key === 'Escape') leave(); });
gbtn.addEventListener('click', () => {
  const on = gbtn.getAttribute('aria-pressed') !== 'true';
  gbtn.setAttribute('aria-pressed', on); gbtn.textContent = on ? '중력 끄기' : '중력 켜기';
  send('gravity', { on });
});
slider.addEventListener('input', () => balls(+slider.value));
let rw = innerWidth;
addEventListener('resize', () => {
  if (mode === 'page' || mode === 'loading') { rw = innerWidth; return; }
  if (innerWidth !== rw) { rw = innerWidth; send('stop'); return finish(); } // text has reflowed
  fit(); send('resize', { w: vw, h: vh });
});
if (window.Worker && window.WebAssembly) btn.hidden = false;
