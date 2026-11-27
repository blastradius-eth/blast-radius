/**
 * The compact controls of a result row: row.extras.controls, the CSV export's extra_controls_* columns and the
 * Control column. Flat and small on purpose (it is stored with every commitment); the full tree (every controller,
 * Safe signers, notes) stays in the cache and is served by GET /api/controls/<chain>/<address>.
 */
import { chainText, effectiveController, type ControllerKind, type Controls, type OwnerKind } from './probe.ts';

export type RowControls = {
  /** 'EOA owner', 'Safe 3/5', 'Timelock 48h -> Safe 4/7', 'Renounced', 'Kill switch, holder unknown', 'Could not be read' */
  summary: string;
  /** What the 'control' condition filters on; null when the contract could not be read. */
  ownerKind: OwnerKind | null;
  /** The effective controller (owner, else admin, else a DEFAULT_ADMIN_ROLE holder, else the proxy admin, else the factory admin that runs its switch). */
  controller: string | null;
  controllerKind: ControllerKind | null;
  /** The controller and who controls it in turn: 'Timelock 48h -> Safe 4/7'. */
  controllerText: string | null;
  paused: boolean | null;
  killed: boolean | null;
  /** Has a pause or kill switch that still works (the condition's `pausable`). */
  pausable: boolean | null;
  upgradeable: boolean | null;
  asOfBlock: number | null;
  /** Only when the contract could not be read: why. */
  error?: string;
};

/** The keys every row view has (error only when the read failed). */
export const ROW_KEYS = ['summary', 'ownerKind', 'controller', 'controllerKind', 'controllerText', 'paused', 'killed', 'pausable', 'upgradeable', 'asOfBlock'] as const;

export function rowView(c: Controls): RowControls {
  if (c.error) return failedRow(c.error, c.asOfBlock);
  const eff = effectiveController(c);
  return {
    summary: c.summary,
    ownerKind: c.ownerKind,
    controller: eff?.address ?? null,
    controllerKind: eff?.kind ?? null,
    controllerText: eff ? chainText(eff) : null,
    paused: c.paused,
    killed: c.killed,
    pausable: c.pausable || c.killable,
    upgradeable: c.upgradeable,
    asOfBlock: c.asOfBlock,
  };
}

/** The row view of a contract whose controls could not be read. */
export function failedRow(error: string, asOfBlock: number | null = null): RowControls {
  return {
    summary: 'Could not be read',
    ownerKind: null,
    controller: null,
    controllerKind: null,
    controllerText: null,
    paused: null,
    killed: null,
    pausable: null,
    upgradeable: null,
    asOfBlock,
    error,
  };
}
