import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

export function AgentAssetSourcesEditor({ value, onChange, project = false, disabled = false, onBrowse }: {
	value: string[] | null;
	onChange: (value: string[] | null) => void;
	project?: boolean;
	disabled?: boolean;
	onBrowse?: () => Promise<string | null>;
}) {
	const { t } = useTranslation();
	const id = useId();
	const [path, setPath] = useState("");
	const [browsing, setBrowsing] = useState(false);
	const [error, setError] = useState<string>();
	const mounted = useRef(true);
	useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
	const locked = disabled || browsing;
	const add = (source: string) => {
		const trimmed = source.trim();
		if (!trimmed) return;
		onChange([...new Set([...(value ?? []), trimmed])]);
		setPath("");
		setError(undefined);
	};
	const browse = async () => {
		if (!onBrowse || locked) return;
		setBrowsing(true); setError(undefined);
		try {
			const selected = await onBrowse();
			if (mounted.current && selected) add(selected);
		} catch (cause) {
			if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
		} finally { if (mounted.current) setBrowsing(false); }
	};
	return <div className="flex flex-col gap-3 px-(--settings-row-inset) py-3">
		{project && <div className="flex items-center justify-between gap-3">
			<Label htmlFor={`${id}-inherit`}>{t("settings.agentAssetSources.inherit")}</Label>
			<Switch id={`${id}-inherit`} checked={value === null} disabled={locked} onCheckedChange={(inherit) => onChange(inherit ? null : [])} />
		</div>}
		{project ? <>
			{value === null ? <p className="text-sm text-settings-muted">{t("settings.agentAssetSources.inherited")}</p> : value.length === 0 ? <p className="text-sm text-settings-muted">{t("settings.agentAssetSources.empty")}</p> : <ul className="flex flex-col gap-2">
				{value.map((source, index) => <li key={index} className="flex min-w-0 items-end gap-2">
					<SourcePath value={source} label={t("settings.agentAssetSources.sourcePath", { number: index + 1 })} disabled={locked} onChange={(next) => onChange(value.map((item, i) => i === index ? next : item))} />
					<Button type="button" variant="quiet" size="sm" disabled={locked} aria-label={t("settings.agentAssetSources.removeSource", { number: index + 1 })} onClick={() => onChange(value.filter((_, i) => i !== index))}>{t("settings.agentAssetSources.remove")}</Button>
				</li>)}
			</ul>}
			<div className="flex flex-wrap items-end gap-2">
				<div className="flex min-w-40 flex-1 flex-col gap-1"><Label htmlFor={`${id}-new`}>{t("settings.agentAssetSources.newSource")}</Label><Input id={`${id}-new`} value={path} disabled={locked || (value?.length ?? 0) >= 64} placeholder={t("settings.agentAssetSources.pathPlaceholder")} onChange={(event) => setPath(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(path); } }} /></div>
				<Button type="button" variant="secondary" size="sm" disabled={locked || !path.trim() || (value?.length ?? 0) >= 64} onClick={() => add(path)}>{t("settings.agentAssetSources.addSource")}</Button>
				{onBrowse && <Button type="button" variant="quiet" size="sm" disabled={locked || (value?.length ?? 0) >= 64} onClick={() => void browse()}>{t("settings.agentAssetSources.browse")}</Button>}
			</div>
			{error && <p role="alert" className="text-sm text-error">{error}</p>}
			<p className="text-sm text-settings-muted">{t("settings.agentAssetSources.nativeLayout")}</p>
			<p className="text-sm text-settings-muted">{t("settings.agentAssetSources.pendingApply")}</p>
		</> : <><Label htmlFor={id}>{t("settings.agentAssetSources.directories")}</Label>
		<textarea id={id} className="settings-field-control min-h-24 w-full px-4 py-3 text-sm" disabled={disabled || value === null} value={(value ?? []).join("\n")} placeholder={t("settings.agentAssetSources.pathPlaceholder")} onChange={(event) => onChange(event.target.value.split("\n"))} onBlur={(event) => onChange(event.target.value.split("\n").map((line) => line.trim()).filter(Boolean))} />
		</>}
		<p className="text-sm text-settings-muted">{t("settings.agentAssetSources.description")}</p>
		<p className="text-sm text-settings-muted">{t("settings.agentAssetSources.support")}</p>
		<p className="text-sm text-settings-muted">{t("settings.agentAssetSources.liveEdits")}</p>
	</div>;
}

function SourcePath({ value, label, disabled, onChange }: { value: string; label: string; disabled: boolean; onChange: (value: string) => void }) {
	const id = useId();
	const [draft, setDraft] = useState(value);
	useEffect(() => setDraft(value), [value]);
	return <div className="flex min-w-0 flex-1 flex-col gap-1"><Label htmlFor={id}>{label}</Label><Input id={id} value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} onBlur={() => { const next = draft.trim(); if (next) onChange(next); else setDraft(value); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur(); } if (event.key === "Escape") { event.preventDefault(); setDraft(value); } }} /></div>;
}
