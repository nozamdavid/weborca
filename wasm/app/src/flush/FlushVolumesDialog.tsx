import React, { useState } from 'react';
import { useAppStore } from '../store/appStore';
import { autoFlushVolumes, MAX_FLUSH_MULTIPLIER, readFlushVolumes } from './flushVolume';
import { Dialog } from '../components/Dialog';
import { useTranslation } from "../i18n";

const MAX = 20000;

/** The purge volume between every pair of filaments (desktop's "Flushing volumes" dialog). */
export const FlushVolumesDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
    const { t } = useTranslation();
  const currentConfig = useAppStore((s) => s.currentConfig);
  const selectedFilaments = useAppStore((s) => s.selectedFilaments);
  const applyOptionChange = useAppStore((s) => s.applyOptionChange);
  const count = selectedFilaments.length;
  const colours = (currentConfig.filament_colour ?? '').split(';').map((c) => c.trim());
  // One block of count × count volumes and one multiplier per nozzle.
  const [matrix, setMatrix] = useState(() => readFlushVolumes(currentConfig));
  const nozzles = Array.from({ length: Math.max(1, matrix.length / (count * count)) }, (_, nozzle) => nozzle);
  // The one that counts in the project's purge mode, as in desktop's dialog.
  const multiplierKey = currentConfig.prime_volume_mode === 'Fast' ? 'flush_multiplier_fast' : 'flush_multiplier';
  const [multipliers, setMultipliers] = useState(() => nozzles.map((n) => parseFloat((currentConfig[multiplierKey] ?? '1').split(',')[n] ?? '1')));
  const setCell = (k: number, text: string) => {
    const v = Math.max(0, Math.min(MAX, parseFloat(text) || 0));
    setMatrix((m) => m.map((x, i) => (i === k ? v : x)));
  };
  const setMultiplier = (nozzle: number, text: string) => {
    const v = Math.max(0, Math.min(MAX_FLUSH_MULTIPLIER, parseFloat(text) || 0));
    setMultipliers((all) => all.map((m, n) => (n === nozzle ? v : m)));
  };
  const apply = async () => {
    await applyOptionChange('flush_volumes_matrix', matrix.join(','), 'filament', undefined, null);
    await applyOptionChange(multiplierKey, multipliers.join(','), 'filament', undefined, null);
    onClose();
  };
  const swatch = (i: number) => <span style={{ display: 'inline-block', width: 14, height: 14, borderRadius: 3, background: colours[i] || '#888', border: '1px solid var(--border-strong)', verticalAlign: 'middle' }} />;

  return (
    <Dialog onClose={onClose} id="flush-dialog" role="dialog" aria-label={t("Flushing volumes")}>
      <div className="modal-content ds-dialog ds-dialog--lg">
        <h3 style={{ margin: 0 }}>{t("Flushing volumes")}</h3>
        <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
          {t("Material purged on the prime tower when changing from the filament in a row to the one in a column, in mm³. The multiplier scales every value.")}</span>
        {nozzles.map((nozzle) => { const prefix = nozzle ? `flush-nozzle${nozzle + 1}` : 'flush', block = nozzle * count * count; return <React.Fragment key={nozzle}>
        {nozzles.length > 1 && <strong style={{ fontSize: '0.8125rem' }}>{t("Nozzle")} {nozzle + 1}</strong>}
        <table style={{ borderCollapse: 'collapse', alignSelf: 'center' }}>
          <thead>
            <tr>
              <th style={{ padding: 4, fontSize: '0.6875rem' }}>{t("from \\ to")}</th>
              {selectedFilaments.map((_, j) => <th key={j} style={{ padding: 4 }}>{swatch(j)} {j + 1}</th>)}
            </tr>
          </thead>
          <tbody>
            {selectedFilaments.map((_, i) => (
              <tr key={i}>
                <th style={{ padding: 4, textAlign: 'right' }}>{i + 1} {swatch(i)}</th>
                {selectedFilaments.map((__, j) => (
                  <td key={j} style={{ padding: 2 }}>
                    <input
                      id={`${prefix}-${i}-${j}`} aria-label={`from ${i + 1} to ${j + 1}`} type="number" min={0} max={MAX} disabled={i === j}
                      value={matrix[block + i * count + j]} onChange={(e) => setCell(block + i * count + j, e.target.value)}
                      style={{ width: 72, background: 'var(--control-bg)', color: 'inherit', border: '1px solid var(--border-color, var(--border-color))', borderRadius: 4, padding: '3px 5px' }}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.75rem' }}>
          {t("Flush multiplier")}<input id={`${prefix}-multiplier`} type="number" step={0.05} min={0} max={MAX_FLUSH_MULTIPLIER} value={multipliers[nozzle]} onChange={(e) => setMultiplier(nozzle, e.target.value)}
            style={{ width: 72, background: 'var(--control-bg)', color: 'inherit', border: '1px solid var(--border-color, var(--border-color))', borderRadius: 4, padding: '3px 5px' }} />
        </label>
        </React.Fragment>; })}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
          <button className="ds-btn" id="flush-auto" title={t("Estimate from the filament colours")} onClick={() => setMatrix(autoFlushVolumes(currentConfig))}>{t("Auto-calculate")}</button>
          <span style={{ display: 'flex', gap: 8 }}>
            <button className="ds-btn" id="flush-cancel" onClick={onClose}>{t("Cancel")}</button>
            <button className="ds-btn ds-btn--primary" id="flush-apply" onClick={() => void apply()}>{t("OK")}</button>
          </span>
        </div>
      </div>
    </Dialog>
  );
};
