import type { ReactNode } from "react";
import type { EditorMode, InputMethod } from "@plannotator/ui/types.ts";
import { RunWieldSegmentedControl } from "@runwield/design-system/components/react/RunWieldSegmentedControl";

type AnnotationOption<Value extends string> = {
    value: Value;
    label: string;
    icon: ReactNode;
};

const inputOptions: AnnotationOption<InputMethod>[] = [
    {
        value: "drag",
        label: "Select",
        icon: (
            <path d="M12 20h-1a2 2 0 0 1-2-2v-2H6m7-8h7a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-7m-8 0H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h1m1-4h1a2 2 0 0 1 2 2v2h1M9 6v12" />
        ),
    },
    {
        value: "pinpoint",
        label: "Pinpoint",
        icon: (
            <>
                <circle cx="12" cy="12" r="10" />
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v4m0 12v4M2 12h4m12 0h4" />
            </>
        ),
    },
];

const modeOptions: AnnotationOption<EditorMode>[] = [
    {
        value: "selection",
        label: "Markup",
        icon: (
            <path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
        ),
    },
    {
        value: "comment",
        label: "Comment",
        icon: <path d="M7 8h10M7 12h4m1 8l-4-4H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-3l-4 4z" />,
    },
    {
        value: "redline",
        label: "Redline",
        icon: (
            <path d="M12 9.75L14.25 12m0 0l2.25 2.25M14.25 12l2.25-2.25M14.25 12L12 14.25m-2.58 4.92l-6.375-6.375a1.125 1.125 0 010-1.59L9.42 4.83c.211-.211.497-.33.796-.33H19.5a2.25 2.25 0 012.25 2.25v10.5a2.25 2.25 0 01-2.25 2.25h-9.284c-.298 0-.585-.119-.796-.33z" />
        ),
    },
    {
        value: "quickLabel",
        label: "Label",
        icon: <path d="M13 10V3L4 14h7v7l9-11h-7z" />,
    },
];

type RunWieldAnnotationToolstripProps = {
    inputMethod: InputMethod;
    onInputMethodChange: (method: InputMethod) => void;
    mode: EditorMode;
    onModeChange: (mode: EditorMode) => void;
    availableModes?: EditorMode[];
};

export function RunWieldAnnotationToolstrip({
    inputMethod,
    onInputMethodChange,
    mode,
    onModeChange,
    availableModes,
}: RunWieldAnnotationToolstripProps) {
    return (
        <div className="rw-plannotator-annotation-toolstrip flex flex-wrap items-center gap-1">
            <RunWieldSegmentedControl role="group" aria-label="Annotation input method">
                {renderOptions(inputOptions, inputMethod, onInputMethodChange)}
            </RunWieldSegmentedControl>
            <RunWieldSegmentedControl role="group" aria-label="Annotation mode">
                {renderOptions(
                    availableModes ? modeOptions.filter(({ value }) => availableModes.includes(value)) : modeOptions,
                    mode,
                    onModeChange,
                )}
            </RunWieldSegmentedControl>
        </div>
    );
}

function renderOptions<Value extends string>(
    options: AnnotationOption<Value>[],
    selected: Value,
    onSelect: (value: Value) => void,
) {
    return options.map(({ value, label, icon }) => (
        <button
            key={value}
            type="button"
            aria-pressed={selected === value}
            title={label}
            onClick={() => onSelect(value)}
        >
            <svg
                aria-hidden="true"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
            >
                {icon}
            </svg>
            <span>{label}</span>
        </button>
    ));
}
