import { useEffect, useRef, useState, type ChangeEvent, type CompositionEvent } from "react";

/** The IME owns the editing buffer until composition finishes. Never write
 * partial phonetic input to URL/filter state, which can overwrite the buffer
 * during a router render. Ordinary typing still updates the filter live. */
export function useImeSearch(value: string, onCommit: (value: string) => void) {
    const [draft, setDraft] = useState(value);
    const composing = useRef(false);
    const committed = useRef(value);

    useEffect(() => {
        committed.current = value;
        if (!composing.current) setDraft(value);
    }, [value]);

    const commit = (next: string) => {
        if (committed.current === next) return;
        committed.current = next;
        onCommit(next);
    };
    return {
        value: draft,
        onCompositionStart: () => { composing.current = true; },
        onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
            composing.current = false;
            const next = event.currentTarget.value;
            setDraft(next);
            commit(next);
        },
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
            const next = event.target.value;
            setDraft(next);
            if (!composing.current && !(event.nativeEvent as InputEvent).isComposing) commit(next);
        },
        // Enter confirms a completed search; an IME candidate's Enter must
        // not publish partial input. Ant Search also checks composition.
        onSearch: (next: string) => {
            if (composing.current) return;
            setDraft(next);
            commit(next);
        },
    };
}
