export type AnnotationDragPayload = {
    type: 'paws-annotation-drag';
    sourceSessionId: string;
    annotationIds: readonly string[];
    numbers: readonly number[];
};

export function registerAnnotationDraggable(_options: {
    element: HTMLElement;
    getPayload: () => AnnotationDragPayload | null;
    onDragStart?: (payload: AnnotationDragPayload) => void;
    onDrop?: () => void;
}): () => void {
    return () => {};
}

export function registerAnnotationDropTarget(_options: {
    element: HTMLElement;
    targetKey: string;
    onDragEnter?: (payload: AnnotationDragPayload) => void;
    onDragLeave?: () => void;
    onDrop: (payload: AnnotationDragPayload) => void;
}): () => void {
    return () => {};
}

export function subscribeAnnotationDragActive(_listener: () => void): () => void {
    return () => {};
}

export function getActiveAnnotationDrag(): AnnotationDragPayload | null {
    return null;
}
