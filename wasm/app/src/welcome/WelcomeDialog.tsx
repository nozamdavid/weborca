import { useEffect } from 'react';
import { Dialog } from '../components/Dialog';
import { useTranslation } from '../i18n';
import { useWizardStore } from '../wizard/wizardStore';
import { recordWelcomeSeen } from './firstVisit';
import './welcome.css';

export function WelcomeDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const wizardOpen = useWizardStore(state => state.open);

  useEffect(() => {
    if (!wizardOpen) recordWelcomeSeen();
  }, [wizardOpen]);

  // A manually opened setup wizard also takes precedence over the welcome.
  if (wizardOpen) return null;

  return (
    <Dialog id="welcome-dialog" onClose={onClose} aria-labelledby="welcome-title">
      <div className="ds-dialog welcome-dialog">
        <div className="ds-dialog__head">
          <h2 id="welcome-title">{t('Welcome to WebOrca')}</h2>
        </div>
        <div className="ds-dialog__body welcome-body">
          <p className="welcome-intro">{t('OrcaSlicer’s 3D printing workflow, in your browser. WebOrca pairs a web interface with OrcaSlicer’s C++ slicing engine compiled to WebAssembly.')}</p>
          <section aria-labelledby="welcome-workflow">
            <h3 id="welcome-workflow">{t('From model to print')}</h3>
            <ol className="welcome-workflow">
              <li>{t('Import an STL, OBJ, STEP or 3MF file, or browse the model catalog. Arrange your models on the plate.')}</li>
              <li>{t('Choose printer, filament and process presets, then slice in the browser.')}</li>
              <li>{t('Inspect layers and toolpaths, export G-code, or save your project as a 3MF.')}</li>
            </ol>
          </section>
          <section aria-labelledby="welcome-devices">
            <h3 id="welcome-devices">{t('On desktop and mobile')}</h3>
            <p>{t('On desktop, use the workspace tabs and settings sidebar. On mobile, use the bottom navigation and Prepare controls to work with your models and settings.')}</p>
          </section>
          <p className="welcome-development">{t('WebOrca is under active development, with full OrcaSlicer desktop feature parity as the goal. Browser features and printer support vary; printer connections need a supported provider and compatible backend.')}</p>
        </div>
        <div className="ds-dialog__foot">
          <button id="welcome-continue" className="ds-btn ds-btn--primary" autoFocus onClick={onClose}>{t('Get started')}</button>
        </div>
      </div>
    </Dialog>
  );
}
