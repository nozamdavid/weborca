import React, { useEffect, useState } from 'react';
import { useAppStore } from '../store/appStore';
import { Dialog } from '../components/Dialog';
import { sliceWarningText, SOFTENING_WARNING } from '../preview/sliceWarnings';
import { useTranslation } from "../i18n";
import './SlicingWarningsDialog.css';

export const SlicingWarningsDialog: React.FC = () => {
  const { t } = useTranslation();
  const result = useAppStore((s) => s.sliceResult);
  const [open, setOpen] = useState(false);
  // Generic PLA on a 55 °C plate always has the softening warning. The slicing statistics show it.
  const warnings = [...new Set(result?.warnings)].filter((warning) => warning !== SOFTENING_WARNING);
  useEffect(() => { setOpen(warnings.length > 0); }, [result]);
  if (!open || !warnings.length) return null;
  return <Dialog onClose={() => setOpen(false)} role="dialog" aria-label={t("Slicing warnings")}>
    <div className="modal-content ds-dialog">
      <h2>{t("Slicing warnings")}</h2>
      <ul className="slicing-warnings-list">
        {warnings.map((warning) => <li key={warning}>{sliceWarningText(warning, t)}</li>)}
      </ul>
      <div className="modal-footer ds-dialog__foot"><button className="ds-btn ds-btn--primary" id="slicing-warnings-close" onClick={() => setOpen(false)}>{t("Close")}</button></div>
    </div>
  </Dialog>;
};
