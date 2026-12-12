/**
 * The seven built-in cards (职位).
 *
 * They are seeded into a fresh positions table so that a new installation has
 * something to bind to on day one, and one of them is more than a default: a
 * session with no binding runs as `temp`, which is why the id is fixed and the
 * row can never be deleted or renamed. A card's layout is editable — only the
 * identity is frozen.
 *
 * Why seven: these are the presets `dsh-zhou` ships (`cordis.patch.yml`), so a
 * card per preset is a card per way this installation is actually used. They
 * are not derived from the presets at runtime — a preset may come and go, a
 * card and the bindings pointing at it may not.
 *
 * @module dsh-zhou/position/cards
 */

import { upsertPosition } from './store.js'

/** The card an unbound session runs as. */
export const TEMP_CARD_ID = 'temp'

/**
 * id → display name. The id is also the preset id for the six preset cards, so
 * the two lists stay readable side by side; `temp` has a preset too, but its
 * role is "the general purpose card", not "the temp preset".
 */
export const BUILTIN_CARDS = Object.freeze([
  { id: 'temp', label: 'Temp 临时' },
  { id: 'wisteria', label: 'Wisteria 主脑' },
  { id: 'mutabilis', label: 'Mutabilis 资产' },
  { id: 'orchid', label: 'Orchid 文职' },
  { id: 'hydrangea', label: 'Hydrangea 侦察' },
  { id: 'begonia', label: 'Begonia 审计' },
  { id: 'prunus', label: 'Prunus 开发' },
])

const BY_ID = new Map(BUILTIN_CARDS.map((card) => [card.id, card]))

/** Is this id one of the seven? */
export function isBuiltinCard(id) {
  return typeof id === 'string' && BY_ID.has(id)
}

/** The built-in card for an id, or undefined. */
export function builtinCard(id) {
  return BY_ID.get(id)
}

/**
 * Add every missing card to a positions document.
 *
 * Existing rows are left alone except for the `builtin` stamp — a table that
 * already carries a card keeps its layout, and a table that pre-dates the
 * cards gets the stamp without any layout change.
 *
 * @param {object} state `{ positions: {...}, ... }`
 * @returns {object} the next state — the same reference when nothing changed,
 *   which is what lets the caller decide whether it has anything to write
 */
export function seedPositions(state) {
  let next = state
  for (const card of BUILTIN_CARDS) {
    const existing = next?.positions?.[card.id]
    if (existing === undefined) {
      next = upsertPosition(next, {
        id: card.id,
        label: card.label,
        builtin: true,
        surface: 'plain',
        preset: null,
        presetTools: 'ignore',
        persona: null,
      })
      continue
    }
    if (existing.builtin !== true) {
      next = {
        ...next,
        positions: { ...next.positions, [card.id]: { ...existing, builtin: true } },
      }
    }
  }
  return next
}
