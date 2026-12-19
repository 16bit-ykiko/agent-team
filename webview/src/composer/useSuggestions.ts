import { useLayoutEffect, useRef, useState } from "react";
import type { Workspace, CommandInfo } from "../state/useServer";
import { isImeKeyEvent } from "../chat/ime";
import type { ComposerState } from "./useComposer";

function tokenAt(text: string, caret: number) {
  const before = text.slice(0, caret);
  const match = before.match(/(?:^|\s)@([\p{L}\p{N}_-]*)$/u) ?? before.match(/^\/([\w-]*)$/);
  if (!match) return null;
  const start = caret - match[1].length - 1;
  const end = caret + (text.slice(caret).match(/^[\p{L}\p{N}_-]* ?/u)?.[0].length ?? 0);
  return { prefix: text[start], start, end, query: match[1].toLowerCase() };
}

export function useSuggestions(
  activeWs: Workspace,
  commands: CommandInfo[],
  composer: ComposerState,
  pickMode: boolean,
) {
  const {
    draft: { text },
    setText,
    insertText,
    send,
  } = composer;
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const composingRef = useRef(false);
  const compositionEndTsRef = useRef(0);
  useLayoutEffect(() => {
    setCaret(null);
    composingRef.current = false;
    compositionEndTsRef.current = 0;
  }, [activeWs.id, pickMode]);
  const token = caret === null || pickMode ? null : tokenAt(text, caret);
  const mentionAgents =
    token?.prefix === "@"
      ? activeWs.agents.filter((a) => a.name.toLowerCase().startsWith(token.query))
      : [];
  const filteredCmds =
    token?.prefix === "/"
      ? commands.filter((c) => c.name.toLowerCase().startsWith(token.query))
      : [];
  const choices = token?.prefix === "@" ? mentionAgents : filteredCmds;
  const selected = Math.min(index, Math.max(0, choices.length - 1));
  const apply = (name: string) => {
    if (!token) return;
    const prefix = text.slice(0, token.start) + token.prefix + name + " ";
    insertText(activeWs.id, prefix + text.slice(token.end), prefix.length);
    setCaret(null);
  };
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (isImeKeyEvent(e, composingRef.current, compositionEndTsRef.current)) return;
    if (choices.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setIndex((selected + (e.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const choice = choices[selected];
        if (choice) apply(choice.name);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setCaret(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send();
    }
  };
  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setCaret(e.target.selectionStart);
    setIndex(0);
    setText(e.target.value);
  };
  return {
    mentionAgents,
    filteredCmds,
    selected,
    apply,
    handleKeyDown,
    handleTextareaChange,
    handleSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) => {
      const { selectionStart, selectionEnd } = event.currentTarget;
      if (selectionStart === caret && selectionStart === selectionEnd) return;
      setIndex(0);
      setCaret(selectionStart === selectionEnd ? selectionStart : null);
    },
    composingRef,
    compositionEndTsRef,
  };
}
