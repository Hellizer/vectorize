// Две стороны одного штриха ищем среди встречных рёбер разных заливок.
// Группировка по направлению ограничивает число проверок на сложных сценах.
export function alignEdges(loops, ink, W, H, tol) {
  const bins = Array.from({length: 90}, () => []);
  const pairs = [];
  for (const loop of loops) {
    for (let i = 0; i < loop.length - 1; i++) {
      const p = loop[i], q = loop[i+1];
      if (!p.straight) continue;
      const dx = q.x-p.x, dy = q.y-p.y, len = Math.hypot(dx,dy);
      if (len < 36) continue;
      const ux = dx/len, uy = dy/len;
      const bin = (Math.floor(Math.atan2(dy,dx)*90/Math.PI)+90)%90;
      const edge = {p,q,loop,len,ux,uy};
      for (let k = -1; k <= 1; k++) for (const other of bins[(bin+90+k)%90]) {
        if (other.loop === loop || ux*other.ux+uy*other.uy > -0.9997) continue;
        const x = other.q.x-p.x, y = other.q.y-p.y;
        const start = x*ux+y*uy;
        const lo = Math.max(0,start), hi = Math.min(len,start+other.len);
        if (hi-lo < Math.max(32,0.65*Math.min(len,other.len))) continue;
        const slope = uy*other.ux-ux*other.uy;
        const gap = y*ux-x*uy + slope*((lo+hi)/2-start);
        if (Math.abs(gap)<1 || Math.abs(gap)>7 || Math.abs(slope)*(hi-lo)>2*tol) continue;
        // В просвете должна быть именно линия, а не узкая цветная вставка.
        let hits = 0;
        for (let j = 0; j < 11; j++) {
          const t = lo+(hi-lo)*(j+0.5)/11;
          const cx = Math.floor(p.x+t*ux-gap*uy/2), cy = Math.floor(p.y+t*uy+gap*ux/2);
          if (cx>=0 && cx<W && cy>=0 && cy<H && ink[cy*W+cx]) hits++;
        }
        if (hits >= 9) pairs.push({edge,other,score:(hi-lo)/Math.abs(gap)});
      }
      bins[bin].push(edge);
    }
  }
  const used = new Set();
  for (const {edge:a,other:b} of pairs.sort((a,b)=>b.score-a.score)) {
    if (used.has(a.p)||used.has(a.q)||used.has(b.p)||used.has(b.q)) continue;
    // Общий наклон, исходные середины. При перспективном схождении
    // или слишком большом сдвиге оставляем независимые стороны.
    const dx = a.len*a.ux-b.len*b.ux, dy = a.len*a.uy-b.len*b.uy;
    const len = Math.hypot(dx,dy), ux = dx/len, uy = dy/len;
    const sx = (ux-a.ux)*a.len/2, sy = (uy-a.uy)*a.len/2;
    const tx = (-ux-b.ux)*b.len/2, ty = (-uy-b.uy)*b.len/2;
    if (Math.max(Math.hypot(sx,sy), Math.hypot(tx,ty)) > Math.min(tol/2,0.55)) continue;
    for (const [e,x,y] of [[a,sx,sy],[b,tx,ty]]) {
      e.p.x -= x; e.p.y -= y; e.q.x += x; e.q.y += y;
      used.add(e.p); used.add(e.q);
    }
  }
}

// На тёмных панелях цвет общей подложки может быть светлее самой панели.
// Восстанавливаем контраст только вдоль подтверждённых прямых. Измеряем
// поперечный профиль в оригинале и рисуем узкую замкнутую заливку.
export function darkEdges(loops, data, L, ink, W, H, tol, layers) {
  const taken = new Set();
  for (const loop of loops) for (let i = 0; i < loop.length-1; i++) {
    const p = loop[i], q = loop[i+1];
    if (!p.straight) continue;
    const len = Math.hypot(q.x-p.x,q.y-p.y);
    if (len < 42) continue;
    const ux = (q.x-p.x)/len, uy = (q.y-p.y)/len;
    const point = (t,s) => ({x:p.x+t*ux-s*uy,y:p.y+t*uy+s*ux});
    const index = (t,s) => {
      const {x,y} = point(t,s);
      return x<0 || y<0 || x>=W || y>=H ? -1 : Math.floor(y)*W+Math.floor(x);
    };
    const samples = [];
    let duplicates = 0;
    for (let t = 2; t < len-2; t++) {
      let best = -1, pos = 0;
      for (let s = -4; s <= 4; s++) {
        const idx = index(t,s);
        if (ink[idx] && L[idx]<0.16 && (best<0 || L[idx]<L[best])) { best=idx; pos=s; }
      }
      if (best<0) continue;
      const a = L[index(t,pos-4)], b = L[index(t,pos+4)];
      if (!(Math.min(a,b)<0.255 && Math.min(a,b)>L[best]+0.055)) continue;
      let left = pos, right = pos;
      const cutoff = Math.min(0.18,L[best]+0.105);
      while (left>pos-3 && L[index(t,left-1)]<cutoff) left--;
      while (right<pos+3 && L[index(t,right+1)]<cutoff) right++;
      if (right-left>3) continue;
      const off = (left+right)/2;
      if (taken.has(best)) duplicates++;
      samples.push({t,off,width:right-left+1,best});
    }
    if (samples.length < 0.78*(len-4) || duplicates > samples.length/3) continue;
    const offset = samples.reduce((s,v)=>s+v.off,0)/samples.length;
    const good = samples.filter(v=>Math.abs(v.off-offset)<=Math.min(1.25,tol+0.4));
    if (good.length < 0.75*(len-4)) continue;
    const radius = good.reduce((s,v)=>s+v.width,0)/(2*good.length);
    const rgb = [0,0,0];
    for (const {best} of good) {
      taken.add(best);
      for (let c=0;c<3;c++) rgb[c]+=data[best*4+c];
    }
    // Продолжаем ребро сквозь дробление соседней тёмной заливки,
    // пока вдоль той же оси сохраняется минимум яркости.
    const extend = (start, step) => {
      let end = start;
      for (let t=start+step; Math.abs(t-end)<=2 && Math.abs(t-start)<=len; t+=step) {
        const j = index(t,offset);
        if (!ink[j] || L[j]>=0.16) continue;
        const side = Math.min(L[index(t,offset-4)], L[index(t,offset+4)]);
        if (!(side > L[j]+0.045)) continue;
        taken.add(j);
        end = t;
      }
      return end;
    };
    const lo = extend(good[0].t,-1), hi = extend(good.at(-1).t,1);
    const poly = [point(lo,offset-radius),point(hi,offset-radius),point(hi,offset+radius),point(lo,offset+radius)];
    poly.push(poly[0]);
    const d = 'M'+poly.map(v=>v.x.toFixed(2)+' '+v.y.toFixed(2)).join('L')+'Z';
    layers.push({area:Math.round(2*radius*(hi-lo)),poly,d,rgb:rgb.map(v=>Math.round(v/good.length))});
  }
}
