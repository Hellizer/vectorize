// Эллипс в нормализованных координатах: Ax² + Bxy + Cy² + Dx + Ey = 1.
// Равномерная выборка по длине не даёт пиксельным ступенькам перевесить
// гладкие участки. Частичные и обрезанные эллипсы проходят общий фитинг.
function solve(rows) {
  for (let k = 0; k < 5; k++) {
    let pivot = k;
    for (let i = k + 1; i < 5; i++) if (Math.abs(rows[i][k]) > Math.abs(rows[pivot][k])) pivot = i;
    [rows[pivot], rows[k]] = [rows[k], rows[pivot]];
    const scale = rows[k][k];
    if (Math.abs(scale) < 1e-8) return null;
    for (let j = k; j <= 5; j++) rows[k][j] /= scale;
    for (let i = 0; i < 5; i++) {
      if (i === k) continue;
      const f = rows[i][k];
      for (let j = k; j <= 5; j++) rows[i][j] -= f * rows[k][j];
    }
  }
  return rows.map(row => row[5]);
}

export function ellipsePath(loop, tol, fitRemainder) {
  if (loop.length < 13) return '';
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, area = 0;
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1], b = loop[i];
    x0 = Math.min(x0, a.x); y0 = Math.min(y0, a.y);
    x1 = Math.max(x1, a.x); y1 = Math.max(y1, a.y);
    area += a.x * b.y - a.y * b.x;
  }
  const w = (x1 - x0) / 2, h = (y1 - y0) / 2, ox = x0 + w, oy = y0 + h;
  // У наклонного узкого овала прямоугольник может быть намного больше фигуры.
  if (Math.min(w,h) < 6 || Math.max(w,h) < 20 || Math.abs(area) < 0.6*w*h) return '';
  const rows = Array.from({length:5}, () => new Float64Array(6));
  const samples = [];
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1], b = loop[i], dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx,dy), count = Math.ceil(len / 2);
    for (let j = 0; j < count; j++) {
      const x = (a.x + dx*j/count - ox)/w, y = (a.y + dy*j/count - oy)/h;
      const v = [x*x,x*y,y*y,x,y,1];
      samples.push([x,y,i-1,len/count]);
      for (let r = 0; r < 5; r++) for (let c = 0; c <= 5; c++) rows[r][c] += v[r]*v[c]*len/count;
    }
  }
  let fit = solve(rows);
  if (!fit) return '';
  // Уточняем параметры без сильного влияния локального выреза.
  for (let pass = 0; pass < 3; pass++) {
    const [a,b,c,d,e] = fit;
    for (const row of rows) row.fill(0);
    for (const [x,y,,weight] of samples) {
      const gradient = Math.hypot((2*a*x+b*y+d)/w, (2*c*y+b*x+e)/h);
      const error = (a*x*x+b*x*y+c*y*y+d*x+e*y-1) / Math.max(gradient,1e-8);
      const k = weight / (1 + (error/1.5)**2);
      const v = [x*x,x*y,y*y,x,y,1];
      for (let r = 0; r < 5; r++) for (let j = 0; j <= 5; j++) rows[r][j] += v[r]*v[j]*k;
    }
    fit = solve(rows);
    if (!fit) return '';
  }
  const [A,B,C,D,E] = fit, det = 4*A*C-B*B;
  if (det <= 1e-6 || A <= 0) return '';
  const cx = (B*E-2*C*D)/det, cy = (B*D-2*A*E)/det;
  const scale = 1 - (D*cx + E*cy)/2;
  // Обратная матрица формы задаёт два сопряжённых радиуса.
  const ux = w*Math.sqrt(4*C*scale/det), uy = -h*B*Math.sqrt(scale/(C*det));
  const vy = h*Math.sqrt(scale/C), X = ox+w*cx, Y = oy+h*cy;
  if (!(ux > 4 && vy > 4) || Math.abs(Math.PI*ux*vy / (Math.abs(area)/2)-1) > 0.065) return '';
  let sum = 0, turn = 0, previous, bad = 0;
  const excluded = new Set();
  for (const [x,y,index] of samples) {
    const u = (x-cx)*w/ux, v = ((y-cy)*h-uy*u)/vy;
    const angle = Math.atan2(v,u);
    if (previous !== undefined) turn += Math.abs(Math.atan2(Math.sin(angle-previous),Math.cos(angle-previous)));
    previous = angle;
    const err = Math.abs(A*x*x+B*x*y+C*y*y+D*x+E*y-1) / Math.hypot((2*A*x+B*y+D)/w,(2*C*y+B*x+E)/h);
    if (!(err <= 2.5*tol)) { excluded.add(index); bad++; }
    else sum += err*err;
  }
  if (turn > 7 || bad > samples.length*0.1 || sum > (samples.length-bad)*tol*tol) return '';
  const point = (a,b) => `${(X+a*ux).toFixed(2)} ${(Y+a*uy+b*vy).toFixed(2)}`;
  if (bad) {
    // У перекрытого овала сохраняем вырезы по исходному контуру.
    const n = loop.length-1;
    const first = excluded.values().next().value;
    const at = t => ({x:X+ux*Math.cos(t),y:Y+uy*Math.cos(t)+vy*Math.sin(t)});
    const angleAt = p => {
      const u = (p.x-X)/ux;
      let t = Math.atan2((p.y-Y-uy*u)/vy,u);
      for (let k = 0; k < 4; k++) {
        const q = at(t), dx = -ux*Math.sin(t), dy = vy*Math.cos(t)-uy*Math.sin(t);
        t += ((p.x-q.x)*dx+(p.y-q.y)*dy)/(dx*dx+dy*dy);
      }
      return t;
    };
    const tau = 2*Math.PI, sign = Math.sign(area);
    const arcs = [];
    let coverage = 0;
    for (let i = first+1; i < first+n;) {
      if (excluded.has(i%n)) { i++; continue; }
      let start = i;
      while (i < first+n && !excluded.has(i%n)) i++;
      let end = i;
      const near = j => {
        const p = loop[j%n], q = at(angleAt(p));
        return Math.hypot(p.x-q.x,p.y-q.y) <= tol;
      };
      while (start < end && !near(start)) start++;
      while (start < end && !near(end)) end--;
      if (end-start < 4) continue;
      const t0 = angleAt(loop[start%n]);
      const arc = ((angleAt(loop[end%n])-t0)*sign+tau)%tau;
      if (arc < 0.6 || arc > 6.24) continue;
      coverage += arc;
      arcs.push({start,end,t0,arc});
    }
    if (coverage < 4 || coverage > tau || arcs.length > 3) return '';
    let d = '';
    for (let i = 0; i < arcs.length; i++) {
      const {end,t0,arc} = arcs[i];
      if (!i) d = 'M'+point(Math.cos(t0), Math.sin(t0));
      const count = Math.ceil(arc/(Math.PI/2)), step = sign*arc/count, h = 4/3*Math.tan(step/4);
      for (let j = 0; j < count; j++) {
        const a = t0+j*step, b = a+step;
        d += 'C'+point(Math.cos(a)-h*Math.sin(a),Math.sin(a)+h*Math.cos(a))+' '+
          point(Math.cos(b)+h*Math.sin(b),Math.sin(b)-h*Math.cos(b))+' '+point(Math.cos(b),Math.sin(b));
      }
      const next = arcs[(i+1)%arcs.length], rest = [at(t0+sign*arc)];
      for (let j = end+1; j < next.start+(i+1===arcs.length ? n : 0); j++) rest.push(loop[j%n]);
      rest.push(at(next.t0));
      d += fitRemainder(rest);
    }
    return d+'Z';
  }
  const k = 4*(Math.SQRT2-1)/3;
  let d = 'M'+point(1,0);
  for (const [x,y] of [[1,0],[0,1],[-1,0],[0,-1]]) {
    d += `C${point(x-k*y,y+k*x)} ${point(-y+k*x,x+k*y)} ${point(-y,x)}`;
  }
  return d+'Z';
}
