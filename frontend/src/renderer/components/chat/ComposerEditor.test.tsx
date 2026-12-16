import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
	$getRoot,
	$getSelection,
	$isElementNode,
	$isRangeSelection,
	$isTextNode,
	BEFORE_INPUT_COMMAND,
	CONTROLLED_TEXT_INSERTION_COMMAND,
	$getNodeByKey,
	$createRangeSelection,
	$setSelection,
	REDO_COMMAND,
	UNDO_COMMAND,
	type LexicalEditor,
	type LexicalNode,
} from "lexical";
import { createRef, type ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";
import { typeInLexicalEditor } from "../../test/lexical";
import { aoBridge } from "../../lib/bridge";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";

function setup(text: string, props: Partial<ComponentProps<typeof ComposerEditor>> = {}) {
	const ref = createRef<ComposerEditorHandle>();
	const onChange = vi.fn();
	const onEnter = vi.fn(() => true);
	const onComplete = vi.fn(() => undefined);
	render(
		<ComposerEditor
				enterSends={true}
			ref={ref}
			label="Composer"
			placeholder="Message"
			menuOpen={false}
			menuId="menu"
			activeIndex={0}
			onChange={onChange}
			onComplete={onComplete}
			onEnter={onEnter}
			onCompositionChange={vi.fn()}
			onKeyDown={vi.fn()}
			onPaste={vi.fn()}
			{...props}
		/>,
	);
	const field = screen.getByRole("combobox", { name: "Composer" });
	const editor = (field as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
	act(() => {
		field.focus();
		ref.current!.setText(text);
	});
	return { ref, field, editor, onChange, onEnter, onComplete };
}

function caret(editor: LexicalEditor, offset: number) {
	act(() =>
		editor.update(
			() => {
				let start = 0;
				const visit = (node: LexicalNode): boolean => {
					if ($isElementNode(node)) return node.getChildren().some(visit);
					const end = start + node.getTextContentSize();
					if (node.getType() === "composer-code-placeholder" && offset === start) {
						const index = node.getIndexWithinParent();
						node.getParentOrThrow().select(index, index);
						return true;
					}
					if ($isTextNode(node) && offset >= start && offset <= end && node.getStyle() !== "display: none") {
						node.select(offset - start, offset - start);
						return true;
					}
					start = end;
					return false;
				};
				visit($getRoot());
			},
			{ discrete: true },
		),
	);
}

function selectRange(editor: LexicalEditor, anchor: number, focus: number) {
	act(() =>
		editor.update(
			() => {
				const selection = $createRangeSelection();
				$setSelection(selection);
				for (const [point, offset] of [
					[selection.anchor, anchor],
					[selection.focus, focus],
				] as const) {
					let start = 0;
					const leaves: LexicalNode[] = [];
					const visit = (node: LexicalNode) => {
						if ($isElementNode(node)) node.getChildren().forEach(visit);
						else leaves.push(node);
					};
					visit($getRoot());
					for (const node of leaves) {
						const end = start + node.getTextContentSize();
						if ($isTextNode(node) && offset >= start && offset <= end && node.getStyle() !== "display: none") {
							point.set(node.getKey(), offset - start, "text");
							break;
						}
						start = end;
					}
				}
			},
			{ discrete: true },
		),
	);
}

describe("composer code editing", () => {
	// Unlike typeInLexicalEditor, retain the user's caret above existing prose.
	async function typeAtCaret(editor: LexicalEditor, text: string) {
		for (const character of text) {
			await act(async () => {
				editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, character);
			});
		}
	}

	it.each(["\n", "\r\n"])("creates an empty typed block above existing prose with %j line endings", async (newline) => {
		const prose = ["following prose", "last line"].join(newline);
		const { editor, ref, field } = setup(newline + prose);
		act(() => editor.update(() => $getRoot().selectStart(), { discrete: true }));
		await typeAtCaret(editor, "```");
		const emptyBlock = ["```", "", "```"].join(newline);
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(emptyBlock + newline + prose));
		expect(ref.current!.getSnapshot().caret).toBe(3 + newline.length);
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
		expect(field.querySelector(".chat-composer-code-block")).not.toHaveTextContent("following prose");
		await typeAtCaret(editor, "code");
		expect(ref.current!.getSnapshot().text).toBe(["```", "code", "```", prose].join(newline));
	});

	it("creates a typed block before prose containing double-backtick inline code", async () => {
		const prose = "Use ``name`` here";
		const { editor, ref, field } = setup(prose);
		caret(editor, 0);
		await typeAtCaret(editor, "```");
		expect(ref.current!.getSnapshot().text).toBe("```\n\n```\n" + prose);
		expect(ref.current!.getSnapshot().caret).toBe(4);
		const blocks = field.querySelectorAll(".chat-composer-code-block");
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).not.toHaveTextContent("Use");
		const inline = field.querySelector<HTMLElement>(".chat-composer-inline-code");
		expect(inline).toHaveTextContent("name");
		expect(blocks[0]).not.toContainElement(inline);
		await typeAtCaret(editor, "code");
		expect(ref.current!.getSnapshot().text).toBe("```\ncode\n```\n" + prose);
	});

	it("handles the native beforeinput path without inserting the third tick twice", async () => {
		const { editor, ref, field } = setup("``\nfollowing");
		caret(editor, 2);
		const event = new InputEvent("beforeinput", { inputType: "insertText", data: "`", cancelable: true });
		await act(async () => {
			expect(editor.dispatchCommand(BEFORE_INPUT_COMMAND, event)).toBe(true);
		});
		expect(event.defaultPrevented).toBe(true);
		expect(ref.current!.getSnapshot().text).toBe("```\n\n```\nfollowing");
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
	});

	it("types two independent blocks before prose and changes only the first block's language", async () => {
		const { editor, ref, field } = setup("following");
		caret(editor, 0);
		await typeAtCaret(editor, "```first");
		fireEvent.keyDown(field, { key: "Tab" });
		await typeAtCaret(editor, "```second");
		const expected = "```\nfirst\n```\n```\nsecond\n```\nfollowing";
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
		const blocks = field.querySelectorAll(".chat-composer-code-block");
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).toHaveTextContent("first");
		expect(blocks[0]).not.toHaveTextContent("second");
		expect(blocks[1]).toHaveTextContent("second");
		expect(blocks[1]).not.toHaveTextContent("following");
		const languages = screen.getAllByRole("combobox", { name: "Code language" });
		await userEvent.click(languages[0]);
		await userEvent.click(screen.getByRole("option", { name: /^python$/ }));
		expect(ref.current!.getSnapshot().text).toBe(expected.replace("```\nfirst", "```python\nfirst"));
		expect(languages[1]).toHaveTextContent("Default");
	});

	it("undoes and redoes typed fence completion as one edit", async () => {
		const source = "``\nfollowing";
		const completed = "```\n\n```\nfollowing";
		const { editor, ref, field } = setup(source);
		caret(editor, 2);
		await typeAtCaret(editor, "`");
		expect(ref.current!.getSnapshot().text).toBe(completed);
		await act(async () => { editor.dispatchCommand(UNDO_COMMAND, undefined); });
		expect(ref.current!.getSnapshot().text).toBe(source);
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(0);
		await act(async () => { editor.dispatchCommand(REDO_COMMAND, undefined); });
		expect(ref.current!.getSnapshot().text).toBe(completed);
		expect(ref.current!.getSnapshot().caret).toBe(4);
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
	});

	it("keeps an existing language-tagged block and following paragraph outside the new block", async () => {
		const existing = "```ts\nexisting code\n```\nfollowing paragraph";
		const { editor, ref, field } = setup("\n" + existing);
		act(() => editor.update(() => $getRoot().selectStart(), { discrete: true }));
		await typeAtCaret(editor, "```");
		expect(ref.current!.getSnapshot().text).toBe("```\n\n```\n" + existing);
		const blocks = field.querySelectorAll(".chat-composer-code-block");
		expect(blocks).toHaveLength(2);
		expect(blocks[0]).not.toHaveTextContent("existing code");
		expect(blocks[1]).toHaveTextContent("existing code");
		expect(blocks[1]).not.toHaveTextContent("following paragraph");
		const languages = screen.getAllByRole("combobox", { name: "Code language" });
		expect(languages[0]).toHaveTextContent("Default");
		expect(languages[1]).toHaveTextContent("ts");
		await typeAtCaret(editor, "new code");
		expect(ref.current!.getSnapshot().text).toBe("```\nnew code\n```\n" + existing);
	});

	it("keeps pasted language-tagged Markdown intact instead of applying the typed shortcut", async () => {
		const { editor, ref, field } = setup("following");
		caret(editor, 0);
		const pasted = "```ts\nconst value = 1;\n```\n";
		fireEvent.paste(field, { clipboardData: { getData: (type: string) => type === "text/plain" ? pasted : "" } });
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(pasted + "following"));
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
		expect(screen.getByRole("combobox", { name: "Code language" })).toHaveTextContent("ts");
	});

	it("does not complete a fence while replacing a range", async () => {
		const { editor, ref } = setup("``replace\nfollowing");
		selectRange(editor, 2, 9);
		await typeAtCaret(editor, "`");
		expect(ref.current!.getSnapshot().text).toBe("```\nfollowing");
	});

	it("does not complete a fence when its third tick is pasted", async () => {
		const { editor, ref, field } = setup("``\nfollowing");
		caret(editor, 2);
		fireEvent.paste(field, { clipboardData: { getData: (type: string) => type === "text/plain" ? "`" : "" } });
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("```\nfollowing"));
	});

	it("does not complete a fence during IME composition", async () => {
		const { editor, ref, field } = setup("``\nfollowing");
		caret(editor, 2);
		fireEvent.compositionStart(field);
		await typeAtCaret(editor, "`");
		expect(ref.current!.getSnapshot().text).toBe("```\nfollowing");
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(0);
		fireEvent.compositionEnd(field);
		await waitFor(() => expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1));
		expect(ref.current!.getSnapshot().text).toBe("```\nfollowing");
	});

	it("leaves backticks typed inside existing code literal", async () => {
		const source = "```ts\n``value\n```\nfollowing";
		const { editor, ref, field } = setup(source);
		caret(editor, 8);
		await typeAtCaret(editor, "`");
		expect(ref.current!.getSnapshot().text).toBe("```ts\n```value\n```\nfollowing");
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
	});

	it("does not complete a fence for a controlled composing input event", async () => {
		const { editor, ref } = setup("``\nfollowing");
		caret(editor, 2);
		const event = new InputEvent("beforeinput", { inputType: "insertText", data: "`", isComposing: true });
		await act(async () => { editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, event); });
		expect(ref.current!.getSnapshot().text).toBe("```\nfollowing");
	});

	it.each([
		["A `abcd` Z", 0, 5, "X`cd` Z", "`cd` Z", "A `ab`"],
		["A `abcd` Z", 5, 0, "X`cd` Z", "`cd` Z", "A `ab`"],
		["A `abcd` Z", 5, 10, "A `ab`X", "A `ab`", "`cd` Z"],
		["A `abcd` Z", 7, 10, "A `abcd`X", "A `abcd`", " Z"],
		["A `abcd` Z", 10, 7, "A `abcd`X", "A `abcd`", " Z"],
		["A `abcd` Z", 0, 3, "X`abcd` Z", "`abcd` Z", "A "],
		["A `abcd` Z", 3, 0, "X`abcd` Z", "`abcd` Z", "A "],
		["A `abcd` M `efgh` Z", 5, 14, "A `ab`X`gh` Z", "A `abgh` Z", "`cd` M `ef`"],
		["A ``abcd`` M `efgh` Z", 6, 16, "A ``ab``X`gh` Z", "A ``abgh`` Z", "``cd`` M `ef`"],
		["A\n```ts\nabcd\n```\nZ", 0, 10, "X\n```ts\ncd\n```\nZ", "```ts\ncd\n```\nZ", "A\n```ts\nab\n```"],
		["A\n```ts\nabcd\n```\nZ", 10, 18, "A\n```ts\nab\n```\nX", "A\n```ts\nab\n```", "```ts\ncd\n```\nZ"],
		["A\n```ts\nabcd\n```\nZ", 12, 18, "A\n```ts\nabcd\n```\nX", "A\n```ts\nabcd\n```", "\nZ"],
		["A\n```ts\nabcd\n```\nZ", 18, 12, "A\n```ts\nabcd\n```\nX", "A\n```ts\nabcd\n```", "\nZ"],
		["A\n```ts\nabcd\n```\nZ", 0, 8, "X\n```ts\nabcd\n```\nZ", "```ts\nabcd\n```\nZ", "A\n"],
		["A\n```ts\nabcd\n```\nZ", 8, 0, "X\n```ts\nabcd\n```\nZ", "```ts\nabcd\n```\nZ", "A\n"],
	])(
		"keeps code boundaries balanced for typing, paste, and cut: %s [%i,%i]",
		async (source, anchor, focus, typed, cut, copied) => {
			const { ref, editor, field } = setup(source);
			selectRange(editor, anchor, focus);
			await act(async () => {
				editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "X");
			});
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(typed));
			act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
			selectRange(editor, anchor, focus);
			fireEvent.paste(field, { clipboardData: { getData: (type: string) => (type === "text/plain" ? "X" : "") } });
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(typed));
			act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
			selectRange(editor, anchor, focus);
			fireEvent.keyDown(field, { key: "Backspace" });
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(cut));
			act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
			selectRange(editor, anchor, focus);
			const setData = vi.fn();
			fireEvent.cut(field, { clipboardData: { setData } });
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(cut));
			expect(setData).toHaveBeenCalledWith("text/plain", copied);
		},
	);

	it.each(["A `value` Z", "A\n```ts\nvalue\n```\nZ"])(
		"undoes ordinary edits without a presentation-only step: %s",
		async (source) => {
			const { ref, editor } = setup(source);
			caret(editor, 1);
			await act(async () => {
				editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "X");
			});
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source.slice(0, 1) + "X" + source.slice(1)));
			act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
			act(() => editor.dispatchCommand(REDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source.slice(0, 1) + "X" + source.slice(1)));
		},
	);

	it("retains the existing code node when an edit only changes surrounding prose", async () => {
		const { editor } = setup("A `value` Z");
		const block = editor
			.getEditorState()
			.read(() => $getRoot().getFirstChildOrThrow<import("lexical").ElementNode>().getChildAtIndex(1)!);
		caret(editor, 1);
		await act(async () => {
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "X");
		});
		expect(editor.getEditorState().read(() => $getNodeByKey(block.getKey()))).toBe(block);
	});
	it.each([
		"before `value` after",
		"``a ` tick``",
		"```ts\nconst a = `b`;\n```",
		"  ````custom option\r\na\r\n\r\nb\r\n`````  \r\nafter",
		"```\n",
		"```\n\n```",
	])("hides recognized markers and round-trips exact Markdown: %s", (text) => {
		const { ref, field } = setup(text);
		expect(ref.current!.getSnapshot().text).toBe(text);
		const markers = field.querySelectorAll('[style="display: none;"]');
		expect(markers.length).toBeGreaterThan(0);
		expect([...markers].map((node) => node.textContent).join("")).toContain("`");
	});

	it.each(["`value`", "```ts\nvalue\n```"])(
		"backspace at the start unwraps code with one undoable edit: %s",
		async (text) => {
			const { ref, editor, field } = setup(text);
			caret(editor, text.indexOf("value"));
			fireEvent.keyDown(field, { key: "Backspace" });
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("value"));
			act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(text));
			act(() => editor.dispatchCommand(REDO_COMMAND, undefined));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("value"));
		},
	);

	it.each([
		["`value`", 6, "ArrowRight", "`value`!"],
		["`value`", 1, "ArrowLeft", "!`value`"],
		["A ``value`` Z", 9, "ArrowRight", "A ``value``! Z"],
		["A ``value`` Z", 4, "ArrowLeft", "A !``value`` Z"],
	])("exits inline code before typing plain text: %s at %i %s", async (source, offset, key, expected) => {
		const { ref, editor, field } = setup(source);
		caret(editor, offset);
		fireEvent.keyDown(field, { key });
		await waitFor(() => expect(editor.getEditorState().read(() => {
			const selection = $getSelection();
			return $isRangeSelection(selection) && selection.hasFormat("code");
		})).toBe(false));
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
		expect(editor.getEditorState().read(() => $getRoot().getAllTextNodes().find((node) => node.getTextContent().includes("!"))?.hasFormat("code"))).toBe(false);
		act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
	});

	it.each([
		["`value`", 1], ["`value`", 3], ["`value`", 6],
		["```ts\nvalue\n```", 6], ["```ts\nvalue\n```", 8], ["```ts\nvalue\n```", 11],
		["```ts\nvalue", 11],
	])("keeps spaces inside code: %s at %i", async (source, offset) => {
		const { ref, editor, field } = setup(source);
		caret(editor, offset);
		expect(fireEvent.keyDown(field, { key: " " })).toBe(true);
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, " "));
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "X"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source.slice(0, offset) + " X" + source.slice(offset)));
		expect(editor.getEditorState().read(() => $getRoot().getAllTextNodes().find((node) => node.getTextContent().includes("X"))?.hasFormat("code"))).toBe(true);
	});

	it.each([
		["`value`", 1, "ArrowUp", "!`value`"],
		["`value`", 6, "ArrowDown", "`value`!"],
		["```ts\nvalue\n```", 6, "ArrowLeft", "!\n```ts\nvalue\n```"],
		["```ts\nvalue\n```", 11, "ArrowRight", "```ts\nvalue\n```\n!"],
		["```ts\nvalue\n```", 8, "ArrowUp", "!\n```ts\nvalue\n```"],
		["```ts\nvalue\n```", 8, "ArrowDown", "```ts\nvalue\n```\n!"],
		["A\n```ts\nvalue\n```\nZ", 10, "ArrowUp", "A!\n```ts\nvalue\n```\nZ"],
		["A\n```ts\nvalue\n```\nZ", 10, "ArrowDown", "A\n```ts\nvalue\n```\n!Z"],
		["```\nfirst\nlast\n```", 6, "ArrowUp", "!\n```\nfirst\nlast\n```"],
		["```\nfirst\nlast\n```", 12, "ArrowDown", "```\nfirst\nlast\n```\n!"],
		["```\nvalue", 9, "ArrowDown", "```\nvalue\n```\n!"],
	])("exits code with %s at %i via %s", async (source, offset, key, expected) => {
		const { ref, editor, field } = setup(source);
		caret(editor, offset);
		expect(fireEvent.keyDown(field, { key })).toBe(false);
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
		expect(editor.getEditorState().read(() => $getRoot().getAllTextNodes().find((node) => node.getTextContent().includes("!"))?.hasFormat("code"))).toBe(false);
	});

	it.each([
		["```\nfirst\nlast\n```", 6, "ArrowDown"],
		["```\nfirst\nlast\n```", 12, "ArrowUp"],
		["`value`", 3, "ArrowUp"],
		["`value`", 3, "ArrowDown"],
	])("leaves native vertical movement inside code alone: %s at %i %s", (source, offset, key) => {
		const { ref, editor, field } = setup(source);
		caret(editor, offset);
		expect(fireEvent.keyDown(field, { key })).toBe(true);
		expect(ref.current!.getSnapshot().text).toBe(source);
	});

	it.each([
		["`value`", 3, "`value`!"],
		["A `value` Z", 5, "A `value`! Z"],
		["```ts\nvalue\n```", 8, "```ts\nvalue\n```\n!"],
		["```ts\nvalue\n```\nZ", 8, "```ts\nvalue\n```\n!Z"],
		["```ts\nvalue", 8, "```ts\nvalue\n```\n!"],
		["```\n\n```", 4, "```\n\n```\n!"],
	])("Tab exits code without inserting a tab: %s at %i", async (source, offset, expected) => {
		const { ref, editor, field } = setup(source);
		caret(editor, offset);
		expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(false);
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
		expect(editor.getEditorState().read(() => $getRoot().getAllTextNodes().find((node) => node.getTextContent().includes("!"))?.hasFormat("code"))).toBe(false);
		expect(document.activeElement).toBe(field);
	});

	it.each(["ArrowUp", "ArrowDown", "Tab"])("creates an empty paragraph outside a terminal code block: %s", async (key) => {
		const { ref, editor, field } = setup("```\nvalue\n```");
		caret(editor, key === "ArrowUp" ? 4 : 9);
		fireEvent.keyDown(field, { key });
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(key === "ArrowUp" ? "\n```\nvalue\n```" : "```\nvalue\n```\n"));
		expect(editor.getEditorState().read(() => $getRoot().getChildrenSize())).toBe(2);
	});

	it.each(["ArrowUp", "ArrowDown", "Tab"])("does not forward a consumed code exit to app shortcuts: %s", (key) => {
		const onKeyDown = vi.fn();
		const { editor, field } = setup("```\nvalue\n```", { onKeyDown });
		caret(editor, 6);
		fireEvent.keyDown(field, { key });
		expect(onKeyDown).not.toHaveBeenCalled();
	});

	it("keeps Tab completion and native focus outside code", async () => {
		const { ref, onComplete } = setup("plain");
		const next = document.createElement("button");
		document.body.append(next);
		await userEvent.tab();
		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ text: "plain" }), "Tab");
		expect(ref.current!.getSnapshot().text).toBe("plain");
		expect(document.activeElement).toBe(next);
		next.remove();
	});

	it("lets a completion consume Tab before leaving code", async () => {
		const onComplete = vi.fn(() => "src/file.ts");
		const { ref, editor, field } = setup("`@src`", { menuOpen: true, onComplete });
		caret(editor, 5);
		expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(false);
		await waitFor(() => expect(field.querySelector('[data-composer-token="file"]')).not.toBeNull());
		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ trigger: expect.objectContaining({ query: "src" }) }), "Tab");
		expect(ref.current!.getSnapshot().text).toContain("src/file.ts");
	});

	it("respects a popup's prevented Tab event", async () => {
		const { ref, editor, field, onComplete } = setup("`value`", { menuOpen: true });
		caret(editor, 3);
		field.addEventListener("keydown", (event) => event.preventDefault(), { capture: true, once: true });
		fireEvent.keyDown(field, { key: "Tab" });
		expect(onComplete).not.toHaveBeenCalled();
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("`va!lue`"));
	});

	it.each(["`value`", "```\nvalue\n```"])("preserves Shift+Tab and composition inside code: %s", async (source) => {
		const { ref, editor, field, onComplete } = setup(source);
		const offset = source.indexOf("value") + 2;
		caret(editor, offset);
		expect(fireEvent.keyDown(field, { key: "Tab", shiftKey: true })).toBe(true);
		fireEvent.compositionStart(field);
		for (const key of ["Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
			expect(fireEvent.keyDown(field, { key })).toBe(true);
		}
		fireEvent.compositionEnd(field);
		expect(onComplete).not.toHaveBeenCalled();
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source.slice(0, offset) + "!" + source.slice(offset)));
	});

	it.each(["`@src`", "```\n@src\n```"])("leaves open-popup arrows and Tab to completion handling: %s", async (source) => {
		const onKeyDown = vi.fn((event: import("react").KeyboardEvent<HTMLDivElement>) => event.preventDefault());
		const { editor, field, ref, onComplete } = setup(source, { menuOpen: true, onKeyDown });
		caret(editor, source.indexOf("@src") + 4);
		for (const key of ["ArrowUp", "ArrowDown", "Tab"]) {
			onKeyDown.mockClear();
			expect(fireEvent.keyDown(field, { key })).toBe(false);
			expect(onKeyDown).toHaveBeenCalledOnce();
		}
		expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ text: source }), "Tab");
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		expect(ref.current!.getSnapshot().text).toBe(source.replace("@src", "@src!"));
	});

	describe.each(["\n", "\r\n"])("keeps adjacent fences balanced with %j line endings", (newline) => {
		describe.each(["typing", "paste", "dictation"])("inserts %s outside the fences", (method) => {
			it.each([
				["Tab", "first"], ["ArrowDown", "first"], ["ArrowUp", "second"],
			])("exits with %s from %s", async (key, block) => {
				const source = ["```ts", "first", "```", "```js", "second", "```"].join(newline);
				const separated = ["```ts", "first", "```", "", "```js", "second", "```"].join(newline);
				const expected = ["```ts", "first", "```", "!", "```js", "second", "```"].join(newline);
				const { editor, field, ref, onEnter } = setup(source);
				caret(editor, source.indexOf(block) + (key === "ArrowUp" ? 0 : block.length));
				fireEvent.keyDown(field, { key });
				await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(separated));
				if (method === "paste") fireEvent.paste(field, { clipboardData: { getData: (type: string) => type === "text/plain" ? "!" : "" } });
				else if (method === "dictation") act(() => ref.current!.insertText("!"));
				else await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
				await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
				expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(2);
				fireEvent.keyDown(field, { key: "Enter" });
				expect(onEnter).toHaveBeenCalledWith(expect.objectContaining({ text: expected }), expect.any(KeyboardEvent));
				act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
				await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(separated));
				expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(2);
				act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
				await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source));
				expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(2);
				act(() => editor.dispatchCommand(REDO_COMMAND, undefined));
				act(() => editor.dispatchCommand(REDO_COMMAND, undefined));
				await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(expected));
			});
		});
	});

	it.each(["```\n", "```\nvalue\n", "```\nvalue\n\n"])("keeps an open fence's trailing empty line inside code until Tab: %s", async (source) => {
		const { editor, field, ref } = setup(source);
		expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(false);
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(source + "\n```\n!"));
		expect(document.activeElement).toBe(field);
		expect(field.querySelectorAll(".chat-composer-code-block")).toHaveLength(1);
	});

	it.each([[1, "ArrowLeft", "ArrowRight"], [6, "ArrowRight", "ArrowLeft"]])(
		"reenters code at the same visible edge: %i",
		async (offset, exit, enter) => {
			const { ref, editor, field } = setup("`value`");
			caret(editor, offset);
			fireEvent.keyDown(field, { key: exit });
			fireEvent.keyDown(field, { key: enter });
			await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(offset === 1 ? "`!value`" : "`value!`"));
		},
	);

	it.each([[1, "ArrowLeft", "ArrowRight"], [6, "ArrowRight", "ArrowLeft"]])(
		"extends and reverses a selection through the hidden boundary: %i",
		async (offset, exit, enter) => {
			const { editor, field, ref } = setup("`value`");
			caret(editor, offset);
			fireEvent.keyDown(field, { key: exit, shiftKey: true });
			await waitFor(() => expect(editor.getEditorState().read(() => {
				const selection = $getSelection();
				return $isRangeSelection(selection) && !selection.isCollapsed();
			})).toBe(true));
			fireEvent.keyDown(field, { key: enter, shiftKey: true });
			await waitFor(() => expect(editor.getEditorState().read(() => $getSelection()?.isCollapsed())).toBe(true));
			fireEvent.keyDown(field, { key: exit, shiftKey: true });
			await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!"));
			await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(offset === 1 ? "!`value`" : "`value`!"));
		},
	);

	it.each(["clear", "setText"] as const)("resets code insertion format when replacing the draft with %s", async (method) => {
		const { editor, field, ref } = setup("`value`");
		caret(editor, 3);
		act(() => {
			if (method === "clear") ref.current!.clear();
			else ref.current!.setText("");
		});
		expect(editor.getEditorState().read(() => {
			const selection = $getSelection();
			return $isRangeSelection(selection) ? [selection.format, selection.style] : undefined;
		})).toEqual([0, ""]);
		await act(async () => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "new draft"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("new draft"));
		expect(field.querySelector("code, .chat-composer-inline-code, .chat-composer-markdown-code")).toBeNull();
	});

	it("deletes the formatting at the closing edge without deleting code", async () => {
		const { ref, editor, field } = setup("`value`");
		caret(editor, 6);
		fireEvent.keyDown(field, { key: "Delete" });
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("value"));
	});

	it("sets a custom fence language, persists the change, and copies only the code", async () => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const { ref, onChange, editor } = setup("````custom\nhello\nworld\n````");
		const dropdown = await screen.findByRole("combobox", { name: "Code language" });
		expect(dropdown).toHaveTextContent("custom");
		await userEvent.click(dropdown);
		await userEvent.click(screen.getByRole("option", { name: /^python$/ }));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("````python\nhello\nworld\n````"));
		expect(onChange.mock.lastCall?.[0].text).toBe("````python\nhello\nworld\n````");
		await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
		expect(copy).toHaveBeenCalledWith("hello\nworld");
		expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
		act(() => editor.dispatchCommand(UNDO_COMMAND, undefined));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("````custom\nhello\nworld\n````"));
		act(() => editor.dispatchCommand(REDO_COMMAND, undefined));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("````python\nhello\nworld\n````"));
		copy.mockRestore();
	});

	it("distinguishes the default language from an explicit plain fence", async () => {
		const { ref } = setup("```\nconst plain = 1;\n```");
		const dropdown = await screen.findByRole("combobox", { name: "Code language" });
		expect(dropdown).toHaveTextContent("Default");
		await userEvent.click(dropdown);
		await userEvent.click(screen.getByRole("option", { name: /^Plain text$/ }));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("```text\nconst plain = 1;\n```"));
		await userEvent.click(dropdown);
		await userEvent.click(screen.getByRole("option", { name: /^Default$/ }));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("```\nconst plain = 1;\n```"));
	});

	it("does not claim copy succeeded when the clipboard rejects it", async () => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockRejectedValue(new Error("denied"));
		setup("```\nhello\n```");
		await userEvent.click(await screen.findByRole("button", { name: "Copy code" }));
		expect(screen.queryByRole("button", { name: "Copied" })).not.toBeInTheDocument();
		copy.mockRestore();
	});

	it("shows collapse controls only for overflowing blocks and keeps the draft intact", async () => {
		const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
		const source = "```\n" + "line\n".repeat(20) + "```";
		const { ref, field } = setup(source);
		const more = await screen.findByRole("button", { name: "Show more" });
		expect(more).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(more);
		expect(field.querySelector(".chat-composer-code-body")).toHaveStyle({ maxHeight: "none" });
		await userEvent.click(screen.getByRole("button", { name: "Show less" }));
		expect(field.querySelector(".chat-composer-code-body")).toHaveStyle({ maxHeight: "160px" });
		expect(ref.current!.getSnapshot().text).toBe(source);
		height.mockRestore();
	});

	it("keeps short blocks free of collapse controls", () => {
		setup("```\nshort\n```");
		expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
	});

	it("defers recognition and edge deletion during composition", async () => {
		const { editor, field, ref, onEnter } = setup("`value");
		fireEvent.compositionStart(field);
		await typeInLexicalEditor(field, "`");
		expect(field.querySelector(".chat-composer-inline-code")).toBeNull();
		fireEvent.keyDown(field, { key: "Enter", isComposing: true });
		expect(onEnter).not.toHaveBeenCalled();
		fireEvent.compositionEnd(field);
		await waitFor(() => expect(field.querySelector(".chat-composer-inline-code")).not.toBeNull());
		expect(ref.current!.getSnapshot().text).toBe("`value`");
		caret(editor, 1);
		fireEvent.compositionStart(field);
		const composingText = ref.current!.getSnapshot().text;
		fireEvent.keyDown(field, { key: "Backspace", isComposing: true });
		expect(ref.current!.getSnapshot().text).toBe(composingText);
		fireEvent.compositionEnd(field);
	});

	it("preserves a range selection through live formatting", async () => {
		const { editor, ref } = setup("before `value` after");
		act(() =>
			editor.update(
				() => {
					const node = $getRoot()
						.getAllTextNodes()
						.find((node) => node.getTextContent() === "value");
					node!.select(0, 5);
				},
				{ discrete: true },
			),
		);
		expect(editor.getEditorState().read(() => $getSelection()?.getTextContent())).toBe("value");
		expect(ref.current!.getSnapshot().text).toBe("before `value` after");
	});

	it("replaces selected code content while preserving its hidden markers", async () => {
		const { editor, ref } = setup("before `value` after");
		act(() =>
			editor.update(
				() => {
					$getRoot()
						.getAllTextNodes()
						.find((node) => node.getTextContent() === "value")!
						.select(0, 5);
				},
				{ discrete: true },
			),
		);
		act(() => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "replacement"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("before `replacement` after"));
	});

	it("preserves selection offsets in ordinary multiline drafts", async () => {
		const { editor, ref } = setup("first\nsecond");
		act(() =>
			editor.update(
				() => {
					$getRoot()
						.getAllTextNodes()
						.find((node) => node.getTextContent() === "second")!
						.select(1, 4);
				},
				{ discrete: true },
			),
		);
		act(() => editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "X"));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe("first\nsXnd"));
	});

	it("places the caret inside a block wrapped on a later paragraph", async () => {
		const { editor, ref, field } = setup("first\nsecond");
		act(() =>
			editor.update(
				() => {
					$getRoot()
						.getAllTextNodes()
						.find((node) => node.getTextContent() === "second")!
						.select(0, 6);
				},
				{ discrete: true },
			),
		);
		act(() => {
			ref.current!.wrapCodeBlock();
		});
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		expect(field).toHaveFocus();
		expect(ref.current!.getSnapshot().text).toBe("first\n```\nsecond\n\n```");
	});

	it("keeps an editable caret between the hidden fences of an empty block", async () => {
		const { editor, ref, field } = setup("");
		act(() => {
			ref.current!.wrapCodeBlock();
		});
		await waitFor(() => expect(field.querySelector(".chat-composer-code-block")).not.toBeNull());
		await act(async () => {
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "hello");
		});
		expect(ref.current!.getSnapshot().text).toBe("```\nhello\n```");
	});

	it("moves by grapheme inside code without splitting an emoji sequence", async () => {
		const { editor, field } = setup("`a👩‍💻b`");
		caret(editor, 8);
		await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
		expect(field).toHaveFocus();
		expect(
			editor.getEditorState().read(() => {
				const selection = $getSelection();
				return $isRangeSelection(selection) ? selection.anchor.offset : undefined;
			}),
		).toBe(1);
	});
});

describe("dictated text insertion", () => {
	it("inserts at a mid-text caret as an undoable edit without sending", async () => {
		const s = setup("hello world");
		caret(s.editor, 6);
		act(() => s.ref.current!.insertText("brave "));
		expect(s.ref.current!.getSnapshot().text).toBe("hello brave world");
		expect(s.onChange).toHaveBeenCalled();
		expect(s.onEnter).not.toHaveBeenCalled();
		await act(async () => s.editor.dispatchCommand(UNDO_COMMAND, undefined));
		expect(s.ref.current!.getSnapshot().text).toBe("hello world");
	});

	it("replaces a range without rebuilding the rest of the draft", () => {
		const s = setup("hello old world");
		selectRange(s.editor, 6, 9);
		act(() => s.ref.current!.insertText("new"));
		expect(s.ref.current!.getSnapshot().text).toBe("hello new world");
	});

	it("retains the selection when keyboard focus moves to a toolbar control", () => {
		const s = setup("hello world");
		caret(s.editor, 6);
		act(() => s.editor.update(() => $setSelection(null), { discrete: true }));
		act(() => s.ref.current!.insertText("new "));
		expect(s.ref.current!.getSnapshot().text).toBe("hello new world");
	});
});

describe("inline attachment references", () => {
	it.each(["/work/Project Files/", "C:\\work\\Project Files\\", ".ao/attachments/attachment-readme.txt"])("inserts %s atomically at the reserved caret and serializes the entire path", async (path) => {
		const { ref, editor, field } = setup("Read here");
		caret(editor, 5);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		caret(editor, 0);
		act(() => ref.current!.fillAttachments(reservation!, [path]));
		await waitFor(() => expect(ref.current!.getSnapshot().text).toBe(`Read ${path} here`));
		const chip = field.querySelector('[data-composer-token="file"]')!;
		expect(chip).toHaveAttribute("contenteditable", "false");
		expect(chip).toHaveAttribute("title", path);
		expect(chip).toHaveTextContent(path.includes("Project") ? "Project Files" : "attachment-readme.txt");
		act(() => ref.current!.removeAttachment(path));
		expect(ref.current!.getSnapshot().text).toBe("Read here");
	});

	it("does not change the draft if a folder picker is cancelled", () => {
		const { ref, editor } = setup("Read here");
		caret(editor, 4);
		act(() => {
			const reservation = ref.current!.reserveAttachments();
			ref.current!.fillAttachments(reservation!, []);
		});
		expect(ref.current!.getSnapshot().text).toBe("Read here");
	});

	it.each(["cancelled picker", "failed staging"])("preserves selected text through a %s", () => {
		const { ref, editor } = setup("Read here");
		selectRange(editor, 5, 9);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		expect(ref.current!.getSnapshot().text).toBe("Read here");
		act(() => ref.current!.fillAttachments(reservation!, []));
		expect(ref.current!.getSnapshot().text).toBe("Read here");
		expect(editor.getEditorState().read(() => $getSelection()?.getTextContent())).toBe("here");
	});

	it("replaces a selected range only on acceptance as one undoable edit", async () => {
		const { ref, editor, field } = setup("Read here please");
		selectRange(editor, 5, 9);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		expect(ref.current!.getSnapshot().text).toBe("Read here please");
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("Read /work/Folder please");
		expect(field.querySelector('[data-composer-token="file"]')).toHaveTextContent("Folder");
		await act(async () => editor.dispatchCommand(UNDO_COMMAND, undefined));
		expect(ref.current!.getSnapshot().text).toBe("Read here please");
		expect(field.querySelector('[data-composer-token="file"]')).toBeNull();
		await act(async () => editor.dispatchCommand(REDO_COMMAND, undefined));
		expect(ref.current!.getSnapshot().text).toBe("Read /work/Folder please");
		expect(field.querySelector('[data-composer-token="file"]')).toHaveTextContent("Folder");
	});

	it("does not overwrite edits to a selected range while staging", () => {
		const { ref, editor } = setup("Read here");
		selectRange(editor, 5, 9);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		act(() => ref.current!.insertText("new text"));
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("Read new text");
	});

	it("does not replace a different occurrence after typing before the pending range", async () => {
		const { ref, editor, field } = setup("x here here");
		selectRange(editor, 7, 11);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		const originalKey = editor.getEditorState().read(() => $getRoot().getFirstDescendant()!.getKey());
		caret(editor, 0);
		await act(async () => { editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "here "); });
		expect(editor.getEditorState().read(() => $getRoot().getFirstDescendant()!.getKey())).toBe(originalKey);
		expect(ref.current!.getSnapshot().text).toBe("here x here here");
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("here x here here");
		expect(field.querySelector('[data-composer-token="file"]')).toBeNull();
	});

	it("leaves the draft intact after typing after the pending range", async () => {
		const { ref, editor, field } = setup("x here here");
		selectRange(editor, 7, 11);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		caret(editor, 11);
		await act(async () => { editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, " here"); });
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("x here here here");
		expect(field.querySelector('[data-composer-token="file"]')).toBeNull();
	});

	it("checks live node versions before a pending edit has notified listeners", () => {
		const { ref, editor } = setup("x here here");
		selectRange(editor, 7, 11);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		act(() => editor.update(() => {
			const node = $getRoot().getFirstDescendant();
			if (!$isTextNode(node)) throw new Error("Expected composer text");
			node.spliceText(0, 0, "here ", true);
			ref.current!.fillAttachments(reservation!, ["/work/Folder"]);
		}, { discrete: true }));
		expect(ref.current!.getSnapshot().text).toBe("here x here here");
	});

	it("keeps a bookmark invalid after an intervening edit is undone", async () => {
		const { ref, editor } = setup("x here here");
		selectRange(editor, 7, 11);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		caret(editor, 0);
		act(() => ref.current!.insertText("here "));
		await act(async () => editor.dispatchCommand(UNDO_COMMAND, undefined));
		expect(ref.current!.getSnapshot().text).toBe("x here here");
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("x here here");
	});

	it("still replaces the original range when only the caret moves during staging", () => {
		const { ref, editor } = setup("x here here");
		selectRange(editor, 7, 11);
		let reservation: string | undefined;
		act(() => { reservation = ref.current!.reserveAttachments(); });
		caret(editor, 0);
		act(() => ref.current!.fillAttachments(reservation!, ["/work/Folder"]));
		expect(ref.current!.getSnapshot().text).toBe("x here /work/Folder ");
	});

	it("restores attached file and folder references from a saved draft", () => {
		const path = "/work/Project Files/";
		const { field, ref } = setup(`Read ${path} please`, { attachments: [{ path, folder: true }] });
		expect(field.querySelector('[data-composer-token="file"]')).toHaveTextContent("Project Files");
		expect(ref.current!.getSnapshot().text).toBe(`Read ${path} please`);
	});
});
