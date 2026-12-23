// Cards for parameter, mission and file proposals from plugins, in the main
// window. Nothing is changed until the pilot presses Review, and even then
// only as unsaved edits in the Params page or the Plan view: their own Write
// buttons are what send anything to the vehicle. File changes open in a dialog
// with a button of its own (PluginFilesDialog.tsx).
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Puzzle, X } from "lucide-react";
import { POPOUT } from "../lib/popout";
import { usePlugins } from "../lib/plugins";
import { dismissProposal, dropProposalsOf, proposalSummary, reviewProposal, useProposals, type Proposal } from "../lib/pluginProposals";
import { useApp } from "../lib/store";
import { pathOfChange } from "../lib/pluginFiles";
import { PluginFilesDialog } from "./PluginFilesDialog";
import { arrow } from "../lib/bidi";

export function PluginProposals() {
  const list = useProposals((s) => s.list);
  const st = usePlugins((s) => s.state);
  // A plugin switched off or removed takes its proposals with it.
  useEffect(() => {
    for (const p of useProposals.getState().list) if (!st?.installed.find((x) => x.id === p.plugin)?.runs) dropProposalsOf(p.plugin);
  }, [st]);
  const reviewing = useProposals((s) => s.reviewing);
  if (POPOUT || !list.length) return null;
  const files = list.find((p) => p.id === reviewing && p.kind === "files");
  if (files) return <PluginFilesDialog key={files.id} p={files} />;
  return (
    <div className="fixed right-14 bottom-24 z-40 flex flex-col gap-2 w-[330px]" data-plugin-proposals>
      {list.slice(-3).map((p) => (
        <Card key={p.id} p={p} />
      ))}
    </div>
  );
}

function Card({ p }: { p: Proposal }) {
  const { t } = useTranslation();
  const review = () => {
    const r = reviewProposal(p);
    if (r !== "ok") useApp.getState().toast("warn", t(`plugins.proposal.${r}`));
  };
  return (
    <div className="rounded-md border border-line bg-panel shadow-lg p-2.5 text-[12px]" data-proposal={p.kind}>
      <div className="flex items-center gap-1.5">
        <Puzzle size={13} className="text-primary shrink-0" />
        <span className="font-semibold truncate flex-1">{t("plugins.proposal.title", { plugin: p.pluginName })}</span>
        <button className="btn btn-ghost h-5 w-5 p-0" title={t("plugins.proposal.dismiss")} onClick={() => dismissProposal(p.id)}>
          <X size={12} />
        </button>
      </div>
      <div className="mt-1 text-muted">{proposalSummary(p)}</div>
      {p.note && <div className="mt-1 text-[11.5px] leading-snug">{p.note}</div>}
      {p.params && (
        <div className="mt-1.5 max-h-28 overflow-y-auto num text-[11px]">
          {p.params.slice(0, 20).map((c) => (
            <div key={c.name} className="flex gap-2">
              <span className="flex-1 truncate">{c.name}</span>
              <span className="text-dim">{c.from}</span>
              <span className="text-dim">{arrow()}</span>
              <span className="text-primary">{c.to}</span>
            </div>
          ))}
          {p.params.length > 20 && <div className="text-dim">{t("plugins.proposal.more", { count: p.params.length - 20 })}</div>}
        </div>
      )}
      {p.files && (
        <div className="mt-1.5 max-h-28 overflow-y-auto num text-[11px]">
          {p.files.map((f, i) => (
            <div key={i} className="truncate" title={pathOfChange(f.change)}>
              {pathOfChange(f.change)}
            </div>
          ))}
        </div>
      )}
      <div className="mt-1.5 text-[10.5px] text-dim leading-snug">{t(`plugins.proposal.${p.kind}Hint`)}</div>
      <div className="mt-2 flex gap-1.5 justify-end">
        <button className="btn h-6 px-2 text-[11px]" onClick={() => dismissProposal(p.id)}>
          {t("plugins.proposal.dismiss")}
        </button>
        <button className="btn btn-primary h-6 px-2 text-[11px]" onClick={review} data-proposal-review>
          {t("plugins.proposal.review")}
        </button>
      </div>
    </div>
  );
}
