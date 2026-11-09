/**
 * Test stand-in for Framer's `framer` module (vitest alias). The render target can be switched
 * to check the canvas (placeholder data, no network) and the live page.
 */
export const ControlType = {
  Boolean: 'boolean',
  Number: 'number',
  String: 'string',
  Color: 'color',
  Enum: 'enum',
  Font: 'font',
  Link: 'link',
  Image: 'image',
  Padding: 'padding',
  BorderRadius: 'borderradius',
} as const;

const controls = new WeakMap<object, Record<string, unknown>>();

export function addPropertyControls(component: object, value: Record<string, unknown>): void {
  controls.set(component, value);
}

export function propertyControlsOf(component: object): Record<string, unknown> | undefined {
  return controls.get(component);
}

let target = 'CANVAS';

export const RenderTarget = {
  canvas: 'CANVAS',
  export: 'EXPORT',
  thumbnail: 'THUMBNAIL',
  preview: 'PREVIEW',
  current: (): string => target,
  hasRestrictions: (): boolean => target === 'CANVAS',
};

export function setRenderTarget(value: 'CANVAS' | 'PREVIEW'): void {
  target = value;
}
