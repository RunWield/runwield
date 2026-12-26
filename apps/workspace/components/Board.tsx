import { PlanBoardDragDrop } from "../islands/PlanBoardDragDrop.tsx";
import { PlanBoardSurface, type PlanBoardProps as SurfaceProps } from "./BoardSurface.tsx";

export { buildPlanBoardSearchIndex } from "./BoardSurface.tsx";

interface PlanBoardProps extends Omit<SurfaceProps, "afterColumns"> {
    staticRender?: boolean;
    staticRenderNotice?: string;
}

export function PlanBoard({ staticRender = false, staticRenderNotice, ...props }: PlanBoardProps) {
    return <PlanBoardSurface {...props} afterColumns={staticRender
        ? (staticRenderNotice && <p className="notice muted board-dnd-status">{staticRenderNotice}</p>)
        : <PlanBoardDragDrop boardId={`status-board-${props.view}`} />} />;
}
