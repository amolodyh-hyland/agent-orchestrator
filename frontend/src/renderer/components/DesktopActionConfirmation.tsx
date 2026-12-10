import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
	desktopConfirmations,
	desktopConfirmationPreview,
	desktopControlReceipt,
	subscribeDesktopConfirmations,
} from "../lib/outer-desktop-confirmation";
import { OuterNativeButton } from "./OuterNativeButton";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

// Existing forms can finish asynchronous preparation before requesting this
// second, exact gesture. A scripted click can open inert data, but cannot
// confirm it; only the isolated preload can spend the displayed stage.
export function DesktopActionConfirmation() {
	const { t } = useTranslation();
	const [entry] = useSyncExternalStore(
		subscribeDesktopConfirmations,
		desktopConfirmations
	);
	if (!entry) return null;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) entry.finish();
			}}
		>
			<DialogContent
				data-dialog-layout="confirm"
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "z-overlay max-h-[80vh] w-[min(440px,calc(100vw-24px))] overflow-y-auto")}
			>
				<div data-slot="dialog-header" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-base">{t("outer.desktopConfirmTitle")}</DialogTitle>
					<DialogDescription className="text-control leading-5 text-settings-muted">
						{t("outer.desktopConfirmDescription")}
					</DialogDescription>
				</div>
				<div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "px-5 pt-0 pb-3")}>
					<pre className="whitespace-pre-wrap break-all text-xs">
						{desktopConfirmationPreview(
							entry.request,
							t("outer.privateValue")
						)}
					</pre>
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
					<Button
						type="button"
						variant="secondary"
						onClick={() => entry.finish()}
					>
						{t("confirm.cancel")}
					</Button>
					<OuterNativeButton
						key={entry.id}
						draft={{
							operation: "control",
							control: {
								action: "desktop.control",
								targetId: "",
								body: entry.request,
							},
						}}
						onResult={(result) =>
							entry.finish(desktopControlReceipt(result))
						}
					>
						{t("outer.desktopConfirm")}
					</OuterNativeButton>
				</div>
			</DialogContent>
		</Dialog>
	);
}
