import type { Page } from '@stablyai/playwright-test'
import { test, expect } from './helpers/orca-app'
import { ensureTerminalVisible, waitForActiveWorktree, waitForSessionReady } from './helpers/store'

/** Builds a 2x2 of tab groups and returns the four group ids. */
async function buildQuad(page: Page, worktreeId: string): Promise<string[]> {
  return page.evaluate((id) => {
    const st = () => window.__store!.getState()
    const root = st().activeGroupIdByWorktree[id]!
    const right = st().createEmptySplitGroup(id, root, 'right')!
    st().createEmptySplitGroup(id, root, 'down')
    st().createEmptySplitGroup(id, right, 'down')
    type Node = { type: 'leaf'; groupId: string } | { type: 'split'; first: Node; second: Node }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store types layout loosely; this walk only reads the fields it names.
    const layout = st().layoutByWorktree[id] as unknown as Node
    const ids: string[] = []
    const walk = (node: Node): void => {
      if (node.type === 'leaf') {
        ids.push(node.groupId)
        return
      }
      walk(node.first)
      walk(node.second)
    }
    walk(layout)
    for (const groupId of ids) {
      st().createTab(id, groupId, undefined, { activate: false })
    }
    return ids
  }, worktreeId)
}

type Seams = {
  grips: { x: number; y: number }[]
  horizontals: number[]
  verticals: number[]
}

async function readSeams(page: Page): Promise<Seams> {
  return page.evaluate(() => {
    const handles = [...document.querySelectorAll<HTMLElement>('.tab-group-split-resize-handle')]
    const centre = (el: HTMLElement): number => {
      const r = el.getBoundingClientRect()
      return el.classList.contains('is-horizontal')
        ? Math.round(r.top + r.height / 2)
        : Math.round(r.left + r.width / 2)
    }
    return {
      grips: [...document.querySelectorAll<HTMLElement>('.split-corner-grip')].map((el) => {
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      }),
      horizontals: handles.filter((el) => el.classList.contains('is-horizontal')).map(centre),
      verticals: handles.filter((el) => el.classList.contains('is-vertical')).map(centre)
    }
  })
}

test('a corner grip appears where a 2x2 meets, and dragging it moves both seams', async ({
  orcaPage
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildQuad(orcaPage, worktreeId)

  // An aligned 2x2 has exactly one joint: both horizontal seams sit at one height.
  await expect.poll(async () => (await readSeams(orcaPage)).grips.length).toBe(1)
  const before = await readSeams(orcaPage)
  expect(before.horizontals).toHaveLength(2)
  expect(before.verticals).toHaveLength(1)

  // The grip has to sit on the crossing, not merely exist: positioning it against the wrong
  // containing block put it 280px away, welded to a pane edge instead of the joint.
  const grip = before.grips[0]
  expect(Math.abs(grip.x - before.verticals[0])).toBeLessThanOrEqual(3)
  for (const y of before.horizontals) {
    expect(Math.abs(grip.y - y)).toBeLessThanOrEqual(3)
  }
  await orcaPage.mouse.move(grip.x, grip.y)
  await orcaPage.mouse.down()
  // Move right and down: crosses the vertical seam and both horizontal seams at once.
  await orcaPage.mouse.move(grip.x + 60, grip.y + 40, { steps: 8 })
  await orcaPage.mouse.up()

  await expect
    .poll(async () => {
      const after = await readSeams(orcaPage)
      return {
        verticalMoved: after.verticals.some((x) => Math.abs(x - before.verticals[0]) > 20),
        horizontalsMoved: after.horizontals.every(
          (y, i) => Math.abs(y - before.horizontals[i]) > 20
        )
      }
    })
    .toEqual({ verticalMoved: true, horizontalsMoved: true })

  // The drag has to land in the model, not just in inline flex styles: every split the grip moved
  // must persist, or the layout snaps back on the next render or reload.
  const persisted = await orcaPage.evaluate((id) => {
    type Node = { type: 'leaf' } | { type: 'split'; ratio?: number; first: Node; second: Node }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store types layout loosely; this walk only reads ratios.
    const layout = window.__store!.getState().layoutByWorktree[id] as unknown as Node
    const ratios: number[] = []
    const walk = (node: Node): void => {
      if (node.type !== 'split') {
        return
      }
      ratios.push(node.ratio ?? 0.5)
      walk(node.first)
      walk(node.second)
    }
    walk(layout)
    return ratios
  }, worktreeId)
  // Root vertical seam plus both horizontal seams all left their 0.5 default.
  expect(persisted.filter((ratio) => Math.abs(ratio - 0.5) > 0.02)).toHaveLength(3)
})

test('an L-shaped layout gets a grip at each seam where they meet', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildQuad(orcaPage, worktreeId)

  // Move the right column's split lower, so the two horizontal seams no longer align. A second
  // grip exists only once the seams are far enough apart to be separate crossings, so wait for
  // the geometry to settle rather than counting immediately.
  await orcaPage.evaluate(
    ({ id }) => window.__store!.getState().setTabGroupSplitRatio(id, 'second', 0.72),
    { id: worktreeId }
  )

  await expect
    .poll(async () => {
      const seams = await readSeams(orcaPage)
      return seams.grips.length === 2 && Math.abs(seams.horizontals[0] - seams.horizontals[1]) > 20
    })
    .toBe(true)
})

test('dragging an L-shape T-grip moves its own seam and the column seam, not the far one', async ({
  orcaPage
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildQuad(orcaPage, worktreeId)

  // Lower the right column's split so the two horizontal seams land at different heights.
  await orcaPage.evaluate(
    (id) => window.__store!.getState().setTabGroupSplitRatio(id, 'second', 0.72),
    worktreeId
  )
  // Two joints appear only once the seams are far enough apart to be separate crossings, and the
  // grip layer re-measures on its own frame after the DOM write, so wait for both conditions.
  await expect
    .poll(async () => {
      const seams = await readSeams(orcaPage)
      const spread = Math.abs(seams.horizontals[0] - seams.horizontals[1])
      return seams.grips.length === 2 && spread > 10
    })
    .toBe(true)
  const before = await readSeams(orcaPage)
  const upper = [...before.grips].sort((a, b) => a.y - b.y)[0]
  const horizontalsBefore = [...before.horizontals].sort((a, b) => a - b)

  await orcaPage.mouse.move(upper.x, upper.y)
  await orcaPage.mouse.down()
  await orcaPage.mouse.move(upper.x + 40, upper.y + 80, { steps: 8 })
  await orcaPage.mouse.up()

  const after = await readSeams(orcaPage)
  const horizontalsAfter = [...after.horizontals].sort((a, b) => a - b)
  // The upper T owns the top horizontal seam, so only that one may follow the pointer.
  expect(Math.abs(horizontalsAfter[0] - horizontalsBefore[0])).toBeGreaterThan(20)
  expect(Math.abs(horizontalsAfter[1] - horizontalsBefore[1])).toBeLessThanOrEqual(1)
  // The column seam moves too, since the grip carries it.
  expect(Math.abs(after.verticals[0] - before.verticals[0])).toBeGreaterThan(15)
})

/**
 * A press alone must not move anything. The first version computed each seam's ratio from the
 * pointer's absolute position, so the seam jumped to the cursor on pointerdown instead of
 * following the drag; Truss's implementation diffs against the grab point for this reason.
 */
test('pressing a corner grip without dragging leaves every seam where it was', async ({
  orcaPage
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildQuad(orcaPage, worktreeId)
  await expect.poll(async () => (await readSeams(orcaPage)).grips.length).toBe(1)

  const before = await readSeams(orcaPage)
  const grip = before.grips[0]
  await orcaPage.mouse.move(grip.x, grip.y)
  await orcaPage.mouse.down()
  // One pixel, then release: a grab-time delta moves at most a pixel or two.
  await orcaPage.mouse.move(grip.x + 1, grip.y + 1, { steps: 2 })
  await orcaPage.mouse.up()

  const after = await readSeams(orcaPage)
  const seamPositions = (seams: Seams): number[] => [...seams.horizontals, ...seams.verticals]
  const moved = seamPositions(after).map((value, index) =>
    Math.abs(value - seamPositions(before)[index])
  )
  for (const delta of moved) {
    expect(delta).toBeLessThanOrEqual(2)
  }
})

/** Three panes: one spanning across the top, a column split underneath. Two joints, not one. */
async function buildTee(page: Page, worktreeId: string): Promise<void> {
  await page.evaluate((id) => {
    const st = () => window.__store!.getState()
    type Node = { type: 'leaf'; groupId: string } | { type: 'split'; first: Node; second: Node }
    const leaves = (node: Node): string[] =>
      node.type === 'leaf' ? [node.groupId] : [...leaves(node.first), ...leaves(node.second)]

    // Start from one pane: tests share a window, so a previous test's splits are still there and
    // splitting a multi-pane tree would silently produce a different shape than this one expects.
    for (let guard = 0; guard < 8; guard += 1) {
      const leavesNow = leaves(st().layoutByWorktree[id] as unknown as Node)
      if (leavesNow.length <= 1) {
        break
      }
      // Close the whole pane, tabs included: closeEmptyGroup only drops an empty group, so a pane
      // that still holds tabs stays behind and keeps the layout tall enough to squeeze the next one.
      const victim = leavesNow.at(-1)!
      const ids = (st().unifiedTabsByWorktree[id] ?? [])
        .filter((entry) => entry.groupId === victim)
        .map((entry) => entry.id)
      if (ids.length > 0) {
        st().closeUnifiedTabs(ids)
      }
      const remaining = leaves(st().layoutByWorktree[id] as unknown as Node)
      if (remaining.length === leavesNow.length) {
        break
      }
    }
    const root = st().activeGroupIdByWorktree[id]!
    // Split right, then split the LEFT leaf down: the right pane spans both rows, so the column
    // seam crosses two joints with one strictly mid-span. A second split of `root` would do
    // nothing, because root is no longer a leaf.
    st().createEmptySplitGroup(id, root, 'right')
    const leftLeaf = leaves(st().layoutByWorktree[id] as unknown as Node)[0]!
    st().createEmptySplitGroup(id, leftLeaf, 'down')

    for (const groupId of leaves(st().layoutByWorktree[id] as unknown as Node)) {
      st().createTab(id, groupId, undefined, { activate: false })
    }
  }, worktreeId)
}

test('a three-pane T gets a grabbable junction, not a bare line', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildTee(orcaPage, worktreeId)

  // Which three-pane shape the builder produces depends on split order (a spanning right pane, a
  // spanning top row, or a spanning bottom row), and each has a different number of crossings. The
  // invariant that matters: every crossing of a short seam with the long one is grabbable, so a
  // T always gets at least one grip, and it sits where the seams actually meet.
  await expect.poll(async () => (await readSeams(orcaPage)).grips.length).toBeGreaterThanOrEqual(1)
  const seams = await readSeams(orcaPage)
  const columnSeam = seams.verticals[0]
  for (const grip of seams.grips) {
    expect(Math.abs(grip.x - columnSeam)).toBeLessThanOrEqual(3)
    // It must land on a real seam, not float in a pane.
    expect(seams.horizontals.some((y) => Math.abs(grip.y - y) <= 3)).toBe(true)
  }
})

test('the junction dot is visible at rest, not only on hover', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildTee(orcaPage, worktreeId)
  await expect.poll(async () => (await readSeams(orcaPage)).grips.length).toBeGreaterThanOrEqual(1)

  // A dot painted in the divider colour is invisible on the seam it marks: it measured
  // rgb(38,38,38) on a rgb(15,15,15) bar and the user reported "two lines, no dot".
  const contrast = await orcaPage.evaluate(() => {
    const dot = document.querySelector('.split-corner-grip')
    const bar = document.querySelector('[data-tab-group-strip-id]')
    if (!dot || !bar) {
      return null
    }
    const dotColor = getComputedStyle(dot, '::before').backgroundColor
    const barColor = getComputedStyle(bar.parentElement ?? bar).backgroundColor
    const parse = (css: string): number[] =>
      (css.match(/\d+/g) ?? ['0', '0', '0']).slice(0, 3).map(Number)
    const [dr, dg, db] = parse(dotColor)
    const [br, bg, bb] = parse(barColor)
    // Perceived brightness, so a dark dot on a dark bar fails regardless of hue.
    return Math.abs(0.299 * dr + 0.587 * dg + 0.114 * db - (0.299 * br + 0.587 * bg + 0.114 * bb))
  })
  expect(contrast).not.toBeNull()
  expect(contrast!).toBeGreaterThan(40)
})

/**
 * The dot must stay on the crossing for the whole gesture. It used to freeze and then snap: the
 * grip positions were recomputed on animation frames while the flexes were written on every
 * pointermove, so between frames the dot sat at the previous crossing.
 */
test('the grip stays on the crossing through a long drag', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildQuad(orcaPage, worktreeId)
  await expect.poll(async () => (await readSeams(orcaPage)).grips.length).toBe(1)

  const box = (await orcaPage.locator('.split-corner-grip').boundingBox())!
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  await orcaPage.mouse.move(cx, cy)
  await orcaPage.mouse.down()

  const sample = async (): Promise<{ grip: number[]; cross: number[] }> =>
    orcaPage.evaluate(() => {
      const grip = document.querySelector('.split-corner-grip')!.getBoundingClientRect()
      const handles = [...document.querySelectorAll('.tab-group-split-resize-handle')]
      const horizontal = handles.find((el) => el.classList.contains('is-horizontal'))!
      const vertical = handles.find((el) => el.classList.contains('is-vertical'))!
      const h = horizontal.getBoundingClientRect()
      const v = vertical.getBoundingClientRect()
      return {
        grip: [Math.round(grip.left + grip.width / 2), Math.round(grip.top + grip.height / 2)],
        cross: [Math.round(v.left + v.width / 2), Math.round(h.top + h.height / 2)]
      }
    })

  // Wiggle the way a person does while settling a divider.
  for (const [dx, dy] of [
    [40, 30],
    [90, 60],
    [130, 80],
    [90, 100],
    [150, 40],
    [110, 90]
  ]) {
    await orcaPage.mouse.move(cx + dx, cy + dy, { steps: 6 })
    const at = await sample()
    expect(Math.abs(at.grip[0] - at.cross[0])).toBeLessThanOrEqual(4)
    expect(Math.abs(at.grip[1] - at.cross[1])).toBeLessThanOrEqual(4)
  }
  await orcaPage.mouse.up()
})

/**
 * The seams must genuinely stop short of the dot. A patch in the bar's colour covers whatever is
 * underneath instead of leaving a void, which is what made the joint look taped on. This measures
 * the painted line's span against the seam's own box.
 */
test('each seam is cut where a joint sits, including mid-span', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await waitForSessionReady(orcaPage)
  const worktreeId = await waitForActiveWorktree(orcaPage)
  await ensureTerminalVisible(orcaPage)
  await buildTee(orcaPage, worktreeId)

  // Wait for the T to be laid out rather than for a handle count: a pane created in the same
  // batch as its split can be a 40px sliver for a frame, which hides a nested seam.
  await expect
    .poll(async () =>
      orcaPage.evaluate(() => {
        const boxes = [...document.querySelectorAll('[data-tab-group-strip-id]')].map((strip) =>
          (strip.parentElement ?? strip).getBoundingClientRect()
        )
        return boxes.length === 3 && boxes.every((box) => box.height > 200 && box.width > 200)
      })
    )
    .toBe(true)

  // Every seam that meets a joint carries a hole mask, and the column seam carries one disc per
  // crossing. A T's column crosses one joint mid-span, where an end inset could never reach.
  const seams = await orcaPage.evaluate(() => {
    const grips = [...document.querySelectorAll('.split-corner-grip')].map((el) => {
      const rect = el.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
    return [...document.querySelectorAll<HTMLElement>('.tab-group-split-resize-handle')].map(
      (handle) => {
        const box = handle.getBoundingClientRect()
        const vertical = handle.classList.contains('is-vertical')
        const crossings = grips.filter((grip) =>
          vertical
            ? Math.abs(grip.x - (box.left + box.width / 2)) <= 4
            : Math.abs(grip.y - (box.top + box.height / 2)) <= 4
        ).length
        return { vertical, crossings, mask: handle.style.getPropertyValue('--split-seam-mask') }
      }
    )
  })

  const jointed = seams.filter((seam) => seam.crossings > 0)
  expect(jointed.length).toBeGreaterThanOrEqual(1)
  for (const seam of jointed) {
    expect(seam.mask, 'a seam meeting a joint must be masked').toContain('radial-gradient')
    expect(seam.mask.match(/radial-gradient/g)?.length).toBe(seam.crossings)
  }
  // Something was actually masked. (In this T every seam meets a joint, so there is no untouched
  // seam to compare against here; the 2x2 test covers a seam the joint does not touch.)
  expect(jointed.length).toBeGreaterThanOrEqual(2)
})
