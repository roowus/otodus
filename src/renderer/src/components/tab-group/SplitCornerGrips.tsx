import { useCallback, useEffect, useRef, useState } from 'react'
import {
  grabbableQuadrants,
  isGrabbableJoint,
  resolveSplitCornerJoints,
  type SplitCornerJoint,
  type SplitSeam
} from '../../../../shared/workspace-layout/tab-groups/split-corner-joints'
import { acquireWebviewsDragPassthrough } from '../browser-pane/host-guest/drag/webview-drag-passthrough'

/** Matches the resize handle's 15–85% travel so a corner cannot collapse a pane. */
const MIN_RATIO = 0.15

/** Diameter of the void the seams leave around a joint, in pixels. Half is inset on each side. */
export const JOINT_GAP_PX = 22
const MAX_RATIO = 0.85

/** One seam the grip moves: which handle to resize around and the box its ratio is measured in. */
type SeamDrag = {
  /** The split this seam belongs to, read from the handle itself. */
  nodePath: string
  direction: 'horizontal' | 'vertical'
  /** The split's own box (the container holding its two panes and this handle). */
  container: HTMLElement
  firstPane: HTMLElement
  secondPane: HTMLElement
}

/** The seam a handle carries: `is-vertical` means a vertical divider, which drags horizontally. */
function seamDirection(element: HTMLElement): 'horizontal' | 'vertical' {
  return element.classList.contains('is-vertical') ? 'horizontal' : 'vertical'
}

/** Reads the live seams and returns a joint's drags, or none if the DOM no longer matches. */
function seamsForJoint(joint: SplitCornerJoint): SeamDrag[] {
  const handles = [...document.querySelectorAll<HTMLElement>('.tab-group-split-resize-handle')]
  return [...joint.horizontal, ...joint.vertical].flatMap((index) => {
    const handle = handles[index]
    const container = handle?.parentElement
    const firstPane = handle?.previousElementSibling
    const secondPane = handle?.nextElementSibling
    if (!container || !(firstPane instanceof HTMLElement) || !(secondPane instanceof HTMLElement)) {
      return []
    }
    const nodePath = handle.getAttribute('data-split-path')
    if (nodePath === null) {
      return []
    }
    return [{ nodePath, direction: seamDirection(handle), container, firstPane, secondPane }]
  })
}

/**
 * The seam ends that stop at a joint, expressed as "this handle's measured start/end is the joint".
 *
 * A seam is one element spanning its container, so the only honest way to open a void around a
 * crossing is to shorten that element. Each joint touches up to four seam ends: the horizontal
 * seam's left and right ends, and the vertical seam's top and bottom ends. Marking them here lets
 * CSS inset just that end's ink, which leaves a real gap rather than a bar-coloured patch over
 * whatever happens to be underneath.
 */
export function seamEndsAtJoints(
  joints: readonly SplitCornerJoint[],
  handles: readonly SplitSeam[],
  tolerance = 4
): { index: number; start: boolean; end: boolean }[] {
  const out = new Map<number, { start: boolean; end: boolean }>()
  const mark = (index: number, side: 'start' | 'end'): void => {
    const current = out.get(index) ?? { start: false, end: false }
    current[side] = true
    out.set(index, current)
  }
  for (const joint of joints) {
    for (const index of [...joint.horizontal, ...joint.vertical]) {
      const handle = handles[index]
      if (!handle) {
        continue
      }
      const horizontalSeam = handle.direction === 'horizontal'
      // The seam runs along x for a horizontal seam and along y for a vertical one.
      const lo = horizontalSeam ? handle.left : handle.top
      const hi = horizontalSeam ? handle.right : handle.bottom
      const at = horizontalSeam ? joint.x : joint.y
      if (Math.abs(at - lo) <= tolerance) {
        mark(index, 'start')
      } else if (Math.abs(at - hi) <= tolerance) {
        mark(index, 'end')
      }
    }
  }
  return [...out.entries()].map(([index, sides]) => ({ index, ...sides }))
}

/**
 * Opens a hole in each seam where a joint sits.
 *
 * Ends used to be pulled back with `left`/`right` insets, which works when a joint is at a seam's
 * end but not when it is mid-span: a T's column seam crosses one joint partway down, so no end
 * inset can open a hole there. The line is masked instead, which leaves a genuine transparent gap
 * at any position along it.
 */
function applySeamGaps(
  root: HTMLElement,
  handles: readonly SplitSeam[],
  joints: SplitCornerJoint[]
): void {
  const elements = [...root.querySelectorAll<HTMLElement>('.tab-group-split-resize-handle')]
  const radius = JOINT_GAP_PX / 2
  elements.forEach((element, index) => {
    const seam = handles[index]
    if (!seam) {
      return
    }
    // Every joint this seam takes part in, measured along the seam's own axis.
    const holes = joints
      .filter((joint) => joint.horizontal.includes(index) || joint.vertical.includes(index))
      .map((joint) => (seam.direction === 'horizontal' ? joint.x - seam.left : joint.y - seam.top))
    if (holes.length === 0) {
      element.style.removeProperty('--split-seam-mask')
      return
    }
    // A transparent disc at each crossing; a transparent margin leaves the rest of the line intact.
    const discs = holes
      .map(
        (at) =>
          `radial-gradient(circle ${radius}px at ${
            seam.direction === 'horizontal' ? `${at}px 50%` : `50% ${at}px`
          }, transparent 99%, #000 100%)`
      )
      .join(',')
    element.style.setProperty('--split-seam-mask', discs)
  })
}

/** Measures the handles in this subtree and returns the joints between their seams. */
function measureJoints(root: HTMLElement): {
  joints: SplitCornerJoint[]
  handles: SplitSeam[]
  gap: { handles: SplitSeam[]; joints: SplitCornerJoint[] }
} {
  const handles: SplitSeam[] = [
    ...root.querySelectorAll<HTMLElement>('.tab-group-split-resize-handle')
  ].map((element, index) => {
    const rect = element.getBoundingClientRect()
    return {
      index,
      direction: seamDirection(element) === 'horizontal' ? 'vertical' : 'horizontal',
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom
    }
  })
  // A joint is a page coordinate, but a grip's left/top are local to its containing block (the
  // overlay, which fills the tree's relative wrapper). Convert here, in the same frame as the
  // measurement, subtracting that wrapper's own origin on both axes.
  const origin = root.getBoundingClientRect()
  // Which panes surround a crossing. Query the pane's OUTER box, tab strip included: the joint
  // lies on the seam's centre line, which is below the upper panes' bodies, so body boxes leave
  // every probe outside a pane. Probes step off the crossing by the seam's half-width plus a few
  // pixels: enough to clear the handle boxes, small enough to stay inside neighbouring panes.
  // A group's root is the direct parent of its tab strip, and is the pane's OUTER box: the strip
  // itself is only the top 40px, and a junction sits below that.
  const panes = [...root.querySelectorAll<HTMLElement>('[data-tab-group-strip-id]')].map(
    (strip) => ({
      id: strip.getAttribute('data-tab-group-strip-id'),
      rect: (strip.parentElement ?? strip).getBoundingClientRect()
    })
  )
  const paneAt = (x: number, y: number): string | null =>
    panes.find(({ rect }) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)
      ?.id ?? null
  // A seam handle is 6px thick, so stepping 7px off the crossing clears it on both axes while
  // staying inside the neighbouring panes (they are hundreds of pixels across).
  const PROBE_X = 7
  const PROBE_Y = 7
  const corners = (x: number, y: number, probeX: number, probeY: number) => ({
    tl: paneAt(x - probeX, y - probeY),
    tr: paneAt(x + probeX, y - probeY),
    bl: paneAt(x - probeX, y + probeY),
    br: paneAt(x + probeX, y + probeY)
  })
  const joints = resolveSplitCornerJoints(handles)
    .filter(isGrabbableJoint)
    // A crossing of two panes is a corner, not a junction: the far side has no pane to give.
    .filter((joint) => grabbableQuadrants(corners(joint.x, joint.y, PROBE_X, PROBE_Y)))
  return {
    joints: joints.map((joint) => ({
      ...joint,
      x: joint.x - origin.left,
      y: joint.y - origin.top
    })),
    handles,
    gap: { handles, joints }
  }
}

/**
 * Grips where split seams meet, so a corner can be dragged and both seams move together.
 *
 * The seams themselves belong to `ResizeHandle`; this only adds the crossings, because a single
 * handle can only own one ratio and a corner needs two. Positions are measured from the live
 * handles rather than derived from the layout tree, so an aligned 2x2 and an L-shape both work.
 */
export function SplitCornerGrips({
  rootRef,
  onRatiosChange
}: {
  rootRef: React.RefObject<HTMLElement | null>
  /** Commit every seam the grip moved, in one update, so the pair cannot land skewed. */
  onRatiosChange: (ratios: { nodePath: string; ratio: number }[]) => void
}) {
  const [joints, setJoints] = useState<SplitCornerJoint[]>([])
  const [dragging, setDragging] = useState(false)
  const cleanupRef = useRef<(() => void) | null>(null)
  /** Re-place this grip from the live seams right now; set on pointerdown, cleared on release. */
  const followRef = useRef<((joint: SplitCornerJoint) => void) | null>(null)

  // Re-measure when the tree changes shape or the window resizes; the handles move with both.
  useEffect(() => {
    const root = rootRef.current
    if (!root) {
      return
    }
    let frame = 0
    const measure = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        // Measure and mark outside the updater: React may call a state updater more than once, so
        // DOM writes belong here, not inside setJoints.
        const measured = measureJoints(root)
        applySeamGaps(root, measured.gap.handles, measured.gap.joints)
        const next = measured.joints
        setJoints((current) => {
          // Keep identity when nothing moved, so a hovered grip is not recreated mid-gesture.
          const same =
            current.length === next.length &&
            current.every(
              (joint, index) =>
                Math.abs(joint.x - next[index].x) < 0.5 && Math.abs(joint.y - next[index].y) < 0.5
            )
          return same ? current : next
        })
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    const mutation = new MutationObserver(measure)
    mutation.observe(root, { childList: true, subtree: true })
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [rootRef])

  useEffect(() => () => cleanupRef.current?.(), [])

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>, joint: SplitCornerJoint) => {
      // Why: the seams' own handlers must not also start a single-axis drag from this press.
      event.preventDefault()
      event.stopPropagation()
      if (cleanupRef.current) {
        return
      }
      const drags = seamsForJoint(joint)
      if (drags.length === 0) {
        return
      }
      const handle = event.currentTarget
      const pointerId = event.pointerId
      handle.setPointerCapture(pointerId)
      setDragging(true)
      const releaseWebviewDragPassthrough = acquireWebviewsDragPassthrough()
      const rects = drags.map((drag) => drag.container.getBoundingClientRect())
      // Diff against the grab point, not the pointer's absolute position: the joint sits at the
      // start of the seam's travel, so an absolute ratio would snap the seam to the pointer on the
      // first move. Truss learned this the same way (its dragJunction takes dx/dy, not x/y).
      const startX = event.clientX
      const startY = event.clientY
      // Remember where the seams started so a wiggle out and back lands exactly where it was.
      const startRatios = drags.map((drag) => {
        const first = Number.parseFloat(drag.firstPane.style.flex) || 0.5
        const second = Number.parseFloat(drag.secondPane.style.flex) || 0.5
        const total = first + second || 1
        return first / total
      })
      const dragged: { nodePath: string; ratio: number }[] = []
      // Place the grip where its own seams now cross. Recomputed from the DOM each move, so it
      // reflects the flexes just written rather than the previous frame's layout.
      followRef.current = (target: SplitCornerJoint) => {
        const tree = rootRef.current ?? document.body
        const live = measureJoints(tree)
        // The gap travels with the joint, so re-mark the seam ends on every move.
        applySeamGaps(tree, live.gap.handles, live.gap.joints)
        const matching = live.joints.find(
          (candidate) =>
            candidate.horizontal.some((index) => target.horizontal.includes(index)) &&
            candidate.vertical.some((index) => target.vertical.includes(index))
        )
        if (!matching) {
          return
        }
        setJoints((current) =>
          current.map((candidate) =>
            candidate.horizontal.some((index) => target.horizontal.includes(index)) &&
            candidate.vertical.some((index) => target.vertical.includes(index))
              ? { ...candidate, x: matching.x, y: matching.y }
              : candidate
          )
        )
      }

      const onPointerMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return
        }
        // A release outside the window arrives as a buttonless move rather than pointerup.
        if (moveEvent.buttons === 0) {
          cleanup()
          return
        }
        drags.forEach((drag, index) => {
          const rect = rects[index]
          // Delta from the grab point, in that container's units.
          const delta =
            drag.direction === 'horizontal'
              ? (moveEvent.clientX - startX) / rect.width
              : (moveEvent.clientY - startY) / rect.height
          const ratio = startRatios[index] + delta
          const clamped = Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio))
          // Write during the drag, as the single-seam handle does, and commit once on release.
          drag.firstPane.style.flex = `${clamped} 1 0%`
          drag.secondPane.style.flex = `${1 - clamped} 1 0%`
          dragged[index] = { nodePath: drag.nodePath, ratio: clamped }
        })
        // Why on every move: the observers fire on their own frame, so between them the dot sat at
        // the previous crossing while the seams had already moved, then snapped forward. Reading
        // the dragged seams here keeps the dot on them move by move.
        followRef.current?.(joint)
      }

      const cleanup = (): void => {
        followRef.current = null
        if (cleanupRef.current !== cleanup) {
          return
        }
        cleanupRef.current = null
        releaseWebviewDragPassthrough()
        setDragging(false)
        const committed = dragged.filter(Boolean)
        if (committed.length > 0) {
          onRatiosChange(committed)
        }
        try {
          if (handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId)
          }
        } catch {
          // Best effort: unmount cleanup can run after Chromium already dropped capture.
        }
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerUp)
        window.removeEventListener('blur', onPointerUp)
      }

      const onPointerUp = (upEvent: Event): void => {
        // Blur is not a pointer event; it ends the gesture unconditionally.
        if (!('pointerId' in upEvent) || upEvent.pointerId === pointerId) {
          cleanup()
        }
      }

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerUp)
      // A release outside a blurred window may never arrive; end the gesture so guests take input.
      window.addEventListener('blur', onPointerUp)
      cleanupRef.current = cleanup
    },
    [onRatiosChange, rootRef]
  )

  if (joints.length === 0) {
    return null
  }
  return (
    <div className="pointer-events-none absolute inset-0 z-30">
      {joints.map((joint) => (
        <div
          key={`${Math.round(joint.x)}:${Math.round(joint.y)}`}
          // The overlay receives page coordinates: it is positioned in the same viewport, so no
          // containing-block maths is involved and nothing is subtracted twice.
          className={`split-corner-grip${dragging ? ' is-dragging' : ''}`}
          style={{ left: joint.x, top: joint.y }}
          onPointerDown={(event) => onPointerDown(event, joint)}
        />
      ))}
    </div>
  )
}
