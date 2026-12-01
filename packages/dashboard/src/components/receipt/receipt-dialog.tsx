import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, ReceiptText, RotateCw, Share2, X } from 'lucide-react';
import type { Locale } from '../../i18n';
import type { FacetOption, FiltersState, OverviewPayload } from '../../hooks/use-overview';
import { useReceipt } from '../../hooks/use-receipt';
import { buildQuery } from '../../utils/data';
import { periods, receiptSpan, type Period, type ReceiptData } from '../../utils/receipt-data';
import { downloadReceipt, paperBlob, receiptFilename, receiptPng } from '../../utils/receipt-export';
import { MultiSelectFilter } from '../filters/multi-select-filter';
import { ReceiptPaper } from './receipt-paper';
import { ReceiptPrinter } from './receipt-printer';
import { receiptCopy } from './copy';
import './receipt.css';

interface Props {
  locale: Locale;
  filters: FiltersState;
  overview: OverviewPayload | null;
  isDemo: boolean;
  onClose: () => void;
}

function PrintedReceipt({ data, labels, period, locale }: {
  data: ReceiptData; labels: string[]; period: Period; locale: Locale;
}) {
  const t = receiptCopy[locale];
  const svg = useRef<SVGSVGElement>(null);
  const [file, setFile] = useState<File>();
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    receiptPng(svg.current!, receiptFilename(data)).then(png => {
      if (active) setFile(png);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [data, labels, period, locale]);
  async function share() {
    if (!file) return;
    try {
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: t.title });
        setMessage(t.shared);
      } else { downloadReceipt(file); setMessage(t.downloaded); }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      downloadReceipt(file);
      setMessage(t.downloaded);
    }
  }
  return <>
    <div className="rc-stage">
      <ReceiptPrinter locale={locale}>
        <ReceiptPaper ref={svg} data={data} labels={labels} period={period} locale={locale} host={location.host}/>
      </ReceiptPrinter>
    </div>
    <footer className="rc-actions">
      <span className="rc-feedback" role="status">{failed ? t.failed : message}</span>
      {failed ? <button onClick={() => {
        const url = URL.createObjectURL(paperBlob(svg.current!));
        window.open(url, '_blank', 'noopener');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }}>{t.fallback}</button> : <>
        <button disabled={!file} onClick={share}><Share2 size={16}/>{t.share}</button>
        <button className="rc-primary" disabled={!file} onClick={() => {
          if (file) { downloadReceipt(file); setMessage(t.downloaded); }
        }}>{message === t.downloaded ? <Check size={16}/> : <Download size={16}/>} {t.saved}</button>
      </>}
    </footer>
  </>;
}

export default function ReceiptDialog({ locale, filters, overview, isDemo, onClose }: Props) {
  const t = receiptCopy[locale];
  const dialog = useRef<HTMLDialogElement>(null);
  const [period, setPeriod] = useState<Period>('daily');
  const [anchor, setAnchor] = useState<string | null>(null);
  const [end, setEnd] = useState('');
  const [inherited, setInherited] = useState(false);
  const [projects, setProjects] = useState<string[]>([]);
  const [showNames, setShowNames] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const el = dialog.current!;
    const previous = document.body.style.overflow;
    el.showModal();
    document.body.style.overflow = 'hidden';
    return () => { el.close(); document.body.style.overflow = previous; };
  }, []);
  const dimensions = inherited ? filters : { mergeModelAliases: filters.mergeModelAliases };
  const span = anchor !== null ? receiptSpan(period, anchor, end) : null;
  const query = isDemo || (!span && anchor !== null) ? null : buildQuery({
    ...dimensions, projects, ...span, range: span ? 'custom' : 'latest',
  });
  const result = useReceipt(query, revision);
  const latest = result.status === 'ready' ? result.data.endDate : '';
  const effective = anchor ?? latest;
  const selected = overview?.filters.selection;
  const options = overview?.filters.options;
  const projectOptions = result.status === 'ready' ? result.projects : options?.projects;
  const labels = useMemo(() => {
    if (!showNames) return [];
    const chosen = (ids: string[], opts?: FacetOption[]) =>
      (opts ?? []).filter(opt => ids.includes(opt.value)).map(opt => opt.label);
    return [...chosen(inherited ? filters.deviceIds ?? [] : [], options?.devices), ...chosen(projects, projectOptions)];
  }, [showNames, inherited, filters, options, projects, projectOptions]);
  const status = isDemo ? t.demo : !query ? t.invalid : result.status === 'ready' ? '' : t[result.status];
  return <dialog ref={dialog} className="rc-dialog" aria-labelledby="rc-title" onCancel={e => { e.preventDefault(); onClose(); }}
    onClick={e => { if (e.target === dialog.current) onClose(); }}>
    <div className="rc-frame">
      <header className="rc-header"><div><ReceiptText size={22}/><h2 id="rc-title">{t.title}</h2></div>
        <div>{!isDemo && <button type="button" title={t.refresh} aria-label={t.refresh}
          disabled={result.status === 'loading' || !query} onClick={() => setRevision(n => n + 1)}><RotateCw size={16}/></button>}
        <button aria-label={t.close} onClick={onClose}><X size={20}/></button></div>
      </header>
      <div className="rc-content">
        <section className="rc-controls" aria-label={t.scope}>
          <label>{t.period}<select aria-label={t.period} value={period} onChange={e => {
            const next = e.target.value as Period;
            const day = effective || new Date().toISOString().slice(0, 10);
            setAnchor(day); setEnd(day); setPeriod(next);
          }}>{periods.map(p => <option key={p} value={p}>{t[p]}</option>)}</select></label>
          <label>{t.date}<input type="date" value={effective} onChange={e => setAnchor(e.target.value)}/></label>
          {period === 'custom' && <label>{t.end}<input type="date" value={end} min={anchor ?? undefined} onChange={e => setEnd(e.target.value)}/></label>}
          <label>{t.scope}<select aria-label={t.scope} value={inherited ? 'dashboard' : 'all'} onChange={e => {
            const use = e.target.value === 'dashboard';
            setInherited(use); setProjects(use ? filters.projects ?? [] : []); setShowNames(false);
          }}><option value="all">{t.all}</option><option value="dashboard">{t.inherit}</option></select></label>
          <details className="rc-options"><summary>{locale === 'zh' ? '筛选与打印选项' : 'Filter & print options'}</summary>
            {projectOptions && <MultiSelectFilter label={t.project} allLabel={locale === 'zh' ? '全部' : 'All'} locale={locale} options={projectOptions} value={projects} onChange={setProjects}/>}
            {selected?.startDate && selected.endDate && <button className="rc-link" onClick={() => {
              setInherited(true); setProjects(filters.projects ?? []); setPeriod('custom'); setAnchor(selected.startDate!); setEnd(selected.endDate!);
            }}>{t.dashboardDates}</button>}
            {(projects.length > 0 || (inherited && !!filters.deviceIds?.length)) && <label className="rc-check">
              <input type="checkbox" checked={showNames} onChange={e => setShowNames(e.target.checked)}/>{t.names}</label>}
          </details>
          <div className="rc-meta">{period === 'weekly' && <p>{t.weekHint}</p>}<p>{t.units}</p></div>
        </section>
        {result.status === 'ready' && !isDemo && query
          ? <PrintedReceipt key={[query, revision, period, locale, JSON.stringify(labels)].join('|')} data={result.data} labels={labels} period={period} locale={locale}/>
          : <div className="rc-stage rc-status" role="status"><ReceiptText size={32}/><p>{status}</p>
            {query && result.status !== 'loading' && <button onClick={() => setRevision(n => n + 1)}>{t.retry}</button>}
          </div>}
      </div>
    </div>
  </dialog>;
}
