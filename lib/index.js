const { collections } = require('@wmfs/cardscript-schema')
const parse = require('esprima').parse
const evaluate = require('static-eval')
const ignoreList = ['CardList']

// An input with showUnder only shows while that choice is selected, as in cardscript-to-quasar's show-under.js
function showUnderCondition (showUnder, dataPath = 'data') {
  if (!showUnder || !showUnder.id) return undefined
  const { id, value } = showUnder
  const literal = typeof value === 'string'
    ? `'${JSON.stringify(value).slice(1, -1).replace(/\\"/g, '\\u0022').replace(/['<>&{}]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))}'`
    : JSON.stringify(value)
  return `[].concat(${dataPath}.${id}).includes(${literal})`
}

// An input's own conditions, with those of the question it's a follow-up to: it only shows while that does.
// before: the elements before it in the same list, where that question is
function ownConditions (element, before) {
  const { showUnder, showWhen } = element
  const under = showUnderCondition(showUnder)
  const i = under ? before.map(e => !!e && e.type === 'Input.ChoiceSet' && e.id === showUnder.id && hasChoice(e, showUnder.value)).lastIndexOf(true) : -1
  return [...(i > -1 ? ownConditions(before[i], before.slice(0, i)) : []), under, showWhen].filter(c => c)
}

function hasChoice ({ choices, choicesPath }, value) {
  return !!choicesPath || (Array.isArray(choices) && choices.some(c => c && c.value === value))
}

module.exports = function (cardscript = {}, data = {}, defaults = {}) {
  let toRemove = []
  const removed = {}

  function extractCollection (element) {
    // A lookup (Action.Execute with ctxPaths) sits in an ActionSet: hidden with its search, its state is reset too (sc-35263)
    if (element.type === 'ActionSet' && Array.isArray(element.actions)) return element.actions
    if (collections[element.type]) {
      const collection = element[collections[element.type]]
      if (collection && Array.isArray(collection)) {
        return collection
      }
    }
  } // extractCollection

  // A condition can fail once a field it uses has been cleared, e.g. data.place.length when place is null.
  // Then it's unknown, like any other condition that can't be worked out: the value is kept, not lost
  function evaluateSafely (ast, vars) {
    try {
      return evaluate(ast, vars)
    } catch (err) {
      return undefined
    }
  } // evaluateSafely

  function isValuePopulated (value) {
    return value !== null && value !== undefined
  } // isValuePopulated

  function parseElement (element, before, inheritedShowWhens, inCardList = false) {
    const collection = extractCollection(element)
    if (collection) {
      if (element.showWhen) inheritedShowWhens.push(element.showWhen)
      collection.forEach((el, i) => parseElement(el, collection.slice(0, i), inheritedShowWhens, inCardList || element.type === 'CardList'))
      if (element.showWhen) inheritedShowWhens.pop()
    } else {
      // Need to acknowledge ignoreList, but need to introduce data path/dottie usage as values can be nested
      const isAction = typeof element.type === 'string' && element.type.startsWith('Action.')
      const isLookup = element.type === 'Action.Execute' && !!element.ctxPaths
      // A lookup is only reset when there's a starting state to reset it to (from cardscript-extract-defaults)
      const lookupHasStart = isLookup && !!defaults.rootView && isValuePopulated(defaults.rootView[element.id])
      // A card list's inputs have their own data, not the card's
      const own = inCardList ? [element.showWhen] : ownConditions(element, before)
      const conditions = [...own, ...inheritedShowWhens].filter(s => s)
      if (element.id && conditions.length && !ignoreList.includes(element.type) && (!isAction || lookupHasStart)) {
        const showWhen = conditions
          .map(s => `(${s})`)
          .join(' && ')

        // Ignore default (element.value)
        if (!(element.id in removed) && isValuePopulated(data[element.id]) && !isValuePopulated(element.value)) {
          const ast = parse(showWhen).body[0].expression
          const res = evaluateSafely(ast, { data })
          // if (res === undefined) {
          //   console.log('------')
          //   console.log(`ID: ${element.id}`)
          //   console.log(`Data: ${data[element.id]}`)
          //   console.log(`Show when: ${showWhen}`)
          // }

          // static-eval - If the expression contained in ast can't be statically resolved, evaluate() returns undefined
          // So cannot use undefined to decide to remove value from data
          if (res === null || res === false) {
            toRemove.push(element.id)
          }
        }
      }
    }
  } // parseElement

  // Clearing a field can hide another, whose showWhen only names the question above it. So check again until nothing more is hidden (sc-34906). Each field is cleared
  // at most once, so this always ends.
  do {
    toRemove = []

    if (cardscript.body) {
      cardscript.body.forEach((el, i) => parseElement(el, cardscript.body.slice(0, i), []))
    }

    for (const key of toRemove) {
      const defaultValue = defaults.rootView ? defaults.rootView[key] : null
      data[key] = isValuePopulated(defaultValue) ? defaultValue : null
      removed[key] = isValuePopulated(defaultValue) ? defaultValue : null
    }
  } while (toRemove.length > 0)

  return [data, removed]
}
