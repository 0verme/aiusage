import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { GripHorizontal } from 'lucide-react';
import type { Locale } from '../../i18n';
import { receiptCopy } from './copy';

export function ReceiptPrinter({ children, locale }: { children: ReactNode; locale: Locale }) {
  const [torn, setTorn] = useState(false);
  const [drag, setDrag] = useState(0);
  const start = useRef<number | null>(null);
  const t = receiptCopy[locale];
  function release() { start.current = null; setDrag(0); }
  const pull = {
    onPointerDown(e: PointerEvent<HTMLElement>) {
      if (torn || e.button !== 0) return;
      start.current = e.clientY;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove(e: PointerEvent<HTMLElement>) {
      if (start.current === null) return;
      const offset = Math.max(0, e.clientY - start.current);
      if (offset >= 38) { setTorn(true); release(); } else setDrag(offset * .45);
    },
    onPointerCancel: release, onPointerUp: release,
  };
  return <div className="rc-printer">
    <div className="rc-machine" aria-hidden="true"><div className="rc-machine-face">
      <span className="rc-indicator"/><b>AIUSAGE</b><span className="rc-vents"/>
    </div><div className="rc-slot"/></div>
    <div className="rc-feed"><div className="rc-print">
      <div className={'rc-sheet' + (torn ? ' rc-detached' : '')} style={drag ? { transform: `translateY(${drag}px) rotate(${drag / 55}deg)` } : undefined}>
        {children}
        <div aria-hidden className="rc-paper-grip" {...pull}/>
      </div>
    </div></div>
    <button type="button" className="rc-tear" {...pull} disabled={torn} onClick={() => setTorn(true)}>
      <GripHorizontal size={15}/>{torn ? t.torn : t.tear}
    </button>
  </div>;
}
