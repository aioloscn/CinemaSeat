import { SEATS, ROWS, ROW_NUMBERS, SEATS_PER_ROW, SCREEN, isTaken, isBest, seatAt } from './layout.js';

const SVG = 'http://www.w3.org/2000/svg';
const el = (name, attributes = {}) => {
  const node = document.createElementNS(SVG, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};

// The seat map: the room seen from above, curved like the real rows, with the screen
// glowing at the top. Point at a seat to preview its view; click it to go and sit there.
export class SeatMap {
  constructor(container, { onPreview, onPick }) {
    this.onPreview = onPreview;
    this.onPick = onPick;

    const width = 296;
    const margin = 20;
    const xs = SEATS.map((s) => s.position.x);
    const zs = SEATS.map((s) => s.position.z);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const scale = (width - margin * 2) / (maxX - minX + 0.6);
    const top = 46;
    const minZ = Math.min(...zs);
    const height = top + (Math.max(...zs) - minZ) * scale + 16;
    const px = (x) => width / 2 + x * scale;
    const py = (z) => top + (z - minZ) * scale;

    const svg = (this.svg = el('svg', { viewBox: `0 0 ${width} ${height.toFixed(1)}`, class: 'map__svg', role: 'group', 'aria-label': 'Seat map' }));

    // The screen, a glowing arc above row A.
    const defs = el('defs');
    const blur = el('filter', { id: 'screen-glow', x: '-20%', y: '-200%', width: '140%', height: '500%' });
    blur.append(el('feGaussianBlur', { stdDeviation: 3 }));
    defs.append(blur);
    svg.append(defs);
    const half = (SCREEN.width / 2) * scale;
    const arc = `M ${width / 2 - half} 16 Q ${width / 2} 26 ${width / 2 + half} 16`;
    svg.append(el('path', { d: arc, class: 'map__screen-glow', filter: 'url(#screen-glow)' }));
    svg.append(el('path', { d: arc, class: 'map__screen' }));
    const label = el('text', { x: width / 2, y: 9, class: 'map__screen-label' });
    label.textContent = '银幕';
    svg.append(label);

    // The best seats, behind them.
    const best = SEATS.filter(isBest);
    const bx = best.map((s) => px(s.position.x));
    const by = best.map((s) => py(s.position.z));
    const pad = 6;
    const zone = el('rect', {
      x: Math.min(...bx) - pad,
      y: Math.min(...by) - pad,
      width: Math.max(...bx) - Math.min(...bx) + pad * 2,
      height: Math.max(...by) - Math.min(...by) + pad * 2,
      rx: 7,
      class: 'map__best',
    });
    svg.append(zone);
    const bestLabel = el('text', { x: width / 2, y: Math.min(...by) - pad - 3, class: 'map__best-label' });
    bestLabel.textContent = '最佳观影区';
    svg.append(bestLabel);

    // Row numbers at both ends.
    for (let row = 0; row < ROWS; row++) {
      for (const seat of [seatAt(row, 1), seatAt(row, SEATS_PER_ROW)]) {
        const side = seat.number === 1 ? -1 : 1;
        const text = el('text', { x: px(seat.position.x) + side * 11, y: py(seat.position.z) + 3, class: 'map__row' });
        text.textContent = ROW_NUMBERS[row];
        svg.append(text);
      }
    }

    // The seats.
    this.nodes = SEATS.map((seat) => {
      const taken = isTaken(seat);
      const node = el('rect', {
        x: -3.8,
        y: -3.5,
        width: 7.6,
        height: 7,
        rx: 1.8,
        transform: `translate(${px(seat.position.x).toFixed(2)} ${py(seat.position.z).toFixed(2)}) rotate(${((-seat.angle * 180) / Math.PI).toFixed(2)})`,
        class: `map__seat${isBest(seat) ? ' is-best' : ''}${taken ? ' is-taken' : ''}`,
        'data-index': seat.index,
        'aria-label': `${seat.row + 1}排${seat.number}座`
          + `${taken ? '，已入座' : ''}${isBest(seat) ? '，最佳观影区' : ''}`,
      });
      svg.append(node);
      return node;
    });

    container.append(svg);

    const seatOf = (event) => {
      const index = event.target.closest?.('.map__seat')?.dataset.index;
      return index === undefined ? null : SEATS[+index];
    };
    svg.addEventListener('pointerover', (event) => {
      const seat = seatOf(event);
      if (seat && event.pointerType === 'mouse') this.onPreview(seat);
    });
    svg.addEventListener('pointerleave', () => this.onPreview(null));
    svg.addEventListener('click', (event) => {
      const seat = seatOf(event);
      if (!seat || isTaken(seat)) return;
      this.onPick(seat);
    });
  }

  setCurrent(seat) {
    this.nodes.forEach((node) => node.classList.remove('is-current'));
    if (seat) this.nodes[seat.index].classList.add('is-current');
  }

  setHovered(index) {
    this.nodes.forEach((node) => node.classList.remove('is-hovered'));
    if (index !== null) this.nodes[index].classList.add('is-hovered');
  }

  setTaken(index, taken) {
    const node = this.nodes[index];
    const seat = SEATS[index];
    if (!node || !seat) return;
    node.classList.toggle('is-taken', Boolean(taken));
    node.setAttribute('aria-label', `${seat.row + 1}排${seat.number}座`
      + `${taken ? '，已入座' : ''}${isBest(seat) ? '，最佳观影区' : ''}`);
  }
}
