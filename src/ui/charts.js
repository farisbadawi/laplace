// Confidence over the current spin: how sure the app is about its call as the ball slows.

export function drawConfidence(canvas, data) {
  const r = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.max(1, r.width), H = Math.max(1, r.height);
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const padL = 34, padR = 8, padT = 8, padB = 18;
  const tl = data.timeline || [];
  const tMax = Math.max(12, tl.length ? tl[tl.length - 1].t + 0.5 : 0, data.tDrop || 0);
  let yMax = 0.25;
  for (const p of tl) yMax = Math.max(yMax, p.windowP * 1.05);
  yMax = Math.min(1, Math.ceil(yMax * 10) / 10);
  const X = (t) => padL + ((W - padL - padR) * t) / tMax;
  const Y = (p) => padT + (H - padT - padB) * (1 - p / yMax);

  g.font = '500 11.5px Barlow, system-ui, sans-serif';
  g.fillStyle = 'rgba(243,238,221,0.5)';
  g.strokeStyle = 'rgba(243,238,221,0.12)';
  g.lineWidth = 1;
  for (let p = 0; p <= yMax + 1e-9; p += yMax > 0.5 ? 0.2 : 0.1) {
    g.beginPath(); g.moveTo(padL, Y(p)); g.lineTo(W - padR, Y(p)); g.stroke();
    g.textAlign = 'right'; g.fillText(`${Math.round(p * 100)}%`, padL - 6, Y(p) + 4);
  }
  g.textAlign = 'center';
  for (let t = 0; t <= tMax; t += tMax > 20 ? 5 : 2) g.fillText(`${t}s`, X(t), H - 4);

  // chance lines
  g.setLineDash([3, 3]);
  g.strokeStyle = 'rgba(243,238,221,0.45)';
  for (const p of [1 / data.N, 5 / data.N]) { g.beginPath(); g.moveTo(padL, Y(p)); g.lineTo(W - padR, Y(p)); g.stroke(); }
  g.setLineDash([]);

  const line = (key, color, width) => {
    if (tl.length < 2) return;
    g.strokeStyle = color; g.lineWidth = width; g.beginPath();
    tl.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p[key])) : g.moveTo(X(p.t), Y(p[key]))));
    g.stroke();
  };
  line('windowP', 'rgba(243,238,221,0.7)', 1.6);
  line('topP', '#D2A94E', 2.2);
  if (data.trueCurve && data.trueCurve.length > 1) {
    g.strokeStyle = '#ffffff'; g.lineWidth = 1.8; g.setLineDash([1.5, 3]); g.beginPath();
    data.trueCurve.forEach((p, i) => (i ? g.lineTo(X(p.t), Y(p.p)) : g.moveTo(X(p.t), Y(p.p))));
    g.stroke();
    g.setLineDash([]);
  }
  if (data.lockT !== null && data.lockT !== undefined) {
    g.strokeStyle = '#D2A94E'; g.lineWidth = 1; g.setLineDash([2, 2]);
    g.beginPath(); g.moveTo(X(data.lockT), padT); g.lineTo(X(data.lockT), H - padB); g.stroke();
    g.setLineDash([]);
    g.fillStyle = '#D2A94E'; g.textAlign = 'left';
    g.fillText('locked', X(data.lockT) + 4, padT + 10);
  }
  if (data.tDrop) {
    const nearEdge = X(data.tDrop) > W - 40;
    g.fillStyle = 'rgba(243,238,221,0.7)'; g.textAlign = nearEdge ? 'right' : 'left';
    g.fillText('drop', X(data.tDrop) + (nearEdge ? -4 : 4), padT + 22);
    g.strokeStyle = 'rgba(243,238,221,0.5)';
    g.beginPath(); g.moveTo(X(data.tDrop), padT); g.lineTo(X(data.tDrop), H - padB); g.stroke();
  }
  if (!tl.length) {
    g.fillStyle = 'rgba(243,238,221,0.5)'; g.textAlign = 'center';
    g.fillText('Appears as soon as a spin starts', (padL + W) / 2, H / 2);
  }
}
