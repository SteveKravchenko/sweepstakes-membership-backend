/**
 * The part of Framer's `framer` module the components use, for the local type check only.
 * Inside Framer the editor provides the real module (https://www.framer.com/developers/).
 * Tests replace it with `tests/framer-stub.ts`.
 */
declare module 'framer' {
  import type { ComponentType } from 'react';

  export enum ControlType {
    Boolean = 'boolean',
    Number = 'number',
    String = 'string',
    Color = 'color',
    Enum = 'enum',
    Font = 'font',
    Link = 'link',
    Image = 'image',
    Padding = 'padding',
    BorderRadius = 'borderradius',
  }

  export interface ControlDescription {
    type: ControlType;
    title?: string;
    description?: string;
    defaultValue?: unknown;
    hidden?(props: Record<string, unknown>): boolean;
    [option: string]: unknown;
  }

  export function addPropertyControls(
    component: ComponentType<never>,
    controls: Record<string, ControlDescription>,
  ): void;

  export enum RenderTarget {
    canvas = 'CANVAS',
    export = 'EXPORT',
    thumbnail = 'THUMBNAIL',
    preview = 'PREVIEW',
  }
  export namespace RenderTarget {
    function current(): RenderTarget;
    function hasRestrictions(): boolean;
  }
}
