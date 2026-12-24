import { useLayoutEffect, type RefObject } from "react";

// Chat tabs keep composers mounted under hidden/inert ancestors to preserve drafts.
// A mounted but hidden composer must never keep the microphone open.
export function elementVisible(node: HTMLElement | null): boolean {
	if (!node?.isConnected) return false;
	for (let ancestor: HTMLElement | null = node; ancestor; ancestor = ancestor.parentElement) {
		if (ancestor.hidden || ancestor.hasAttribute("inert") || ancestor.getAttribute("aria-hidden") === "true") return false;
		const style = getComputedStyle(ancestor);
		if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
	}
	return true;
}

/**
 * Ends a running dictation as soon as its composer is hidden. The ancestors'
 * visibility attributes are observed only while dictation runs.
 */
export function useDictationVisibility(anchor: RefObject<HTMLElement | null>, active: boolean, halt: () => void) {
	useLayoutEffect(() => {
		if (!active) return;
		const check = () => {
			if (!elementVisible(anchor.current)) halt();
		};
		const observer = new MutationObserver(check);
		for (let node = anchor.current; node; node = node.parentElement) {
			observer.observe(node, { attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden", "class", "style"] });
		}
		check();
		window.addEventListener("resize", check);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", check);
		};
	}, [anchor, active, halt]);
}
