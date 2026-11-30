import 'server-only'

import { MongoClient, type Collection, type Db, type Document } from 'mongodb'

let localMongoClientPromise: Promise<MongoClient> | undefined

declare global {
  var mongoClientPromise: Promise<MongoClient> | undefined
  var __mockMongoCollections: Map<string, Map<string, Record<string, unknown>>> | undefined
}

function getMockCollection<TSchema extends Document>(name: string): Collection<TSchema> {
  if (!globalThis.__mockMongoCollections) {
    globalThis.__mockMongoCollections = new Map()
  }
  let store = globalThis.__mockMongoCollections.get(name)
  if (!store) {
    store = new Map()
    globalThis.__mockMongoCollections.set(name, store)
  }

  const matchesFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
    for (const [key, val] of Object.entries(filter)) {
      if (key === 'savedDecks.id') {
        const decks = Array.isArray(doc.savedDecks) ? doc.savedDecks : []
        if (!decks.some((d) => d && typeof d === 'object' && (d as Record<string, unknown>).id === val)) {
          return false
        }
      } else if (doc[key] !== val) {
        return false
      }
    }
    return true
  }

  const applyUpdate = (
    doc: Record<string, unknown>,
    update: Record<string, unknown>,
    isInsert: boolean,
  ) => {
    if (isInsert && update.$setOnInsert && typeof update.$setOnInsert === 'object') {
      Object.assign(doc, structuredClone(update.$setOnInsert))
    }
    if (update.$set && typeof update.$set === 'object') {
      for (const [key, val] of Object.entries(update.$set as Record<string, unknown>)) {
        if (key === 'savedDecks.$') {
          // Handled via filter match if needed; replace matching element
          continue
        }
        doc[key] = structuredClone(val)
      }
    }
    if (update.$push && typeof update.$push === 'object') {
      for (const [key, spec] of Object.entries(update.$push as Record<string, unknown>)) {
        const arr = Array.isArray(doc[key]) ? [...(doc[key] as unknown[])] : []
        if (spec && typeof spec === 'object' && '$each' in spec) {
          const { $each, $position } = spec as { $each: unknown[]; $position?: number }
          const items = structuredClone($each)
          if (typeof $position === 'number') {
            arr.splice($position, 0, ...items)
          } else {
            arr.push(...items)
          }
        } else {
          arr.push(structuredClone(spec))
        }
        doc[key] = arr
      }
    }
    if (update.$pull && typeof update.$pull === 'object') {
      for (const [key, cond] of Object.entries(update.$pull as Record<string, unknown>)) {
        const arr = Array.isArray(doc[key]) ? (doc[key] as unknown[]) : []
        if (cond && typeof cond === 'object') {
          doc[key] = arr.filter((item) => {
            if (!item || typeof item !== 'object') return true
            return !Object.entries(cond as Record<string, unknown>).every(
              ([ck, cv]) => (item as Record<string, unknown>)[ck] === cv,
            )
          })
        }
      }
    }
  }

  const mock = {
    async findOne(filter: Record<string, unknown>) {
      for (const doc of store!.values()) {
        if (matchesFilter(doc, filter)) {
          return structuredClone(doc)
        }
      }
      return null
    },
    find(filter: Record<string, unknown>) {
      const matched = () => {
        const results: Record<string, unknown>[] = []
        for (const doc of store!.values()) {
          if (matchesFilter(doc, filter)) {
            results.push(structuredClone(doc))
          }
        }
        return results
      }
      return {
        async toArray() {
          return matched()
        },
      }
    },
    async deleteOne(filter: Record<string, unknown>) {
      for (const [id, doc] of store!.entries()) {
        if (matchesFilter(doc, filter)) {
          store!.delete(id)
          return { acknowledged: true, deletedCount: 1 }
        }
      }
      return { acknowledged: true, deletedCount: 0 }
    },
    async insertOne(doc: Record<string, unknown>) {
      const id = typeof doc._id === 'string' ? doc._id : crypto.randomUUID()
      store!.set(id, { ...structuredClone(doc), _id: id })
      return { acknowledged: true, insertedId: id }
    },
    async updateOne(
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { upsert?: boolean },
    ) {
      for (const [id, doc] of store!.entries()) {
        if (matchesFilter(doc, filter)) {
          const setObj = update.$set as Record<string, unknown> | undefined
          if (setObj && 'savedDecks.$' in setObj && 'savedDecks.id' in filter && Array.isArray(doc.savedDecks)) {
            doc.savedDecks = doc.savedDecks.map((d) =>
              d && typeof d === 'object' && (d as Record<string, unknown>).id === filter['savedDecks.id']
                ? structuredClone(setObj['savedDecks.$'])
                : d,
            )
          }
          applyUpdate(doc, update, false)
          store!.set(id, doc)
          return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null }
        }
      }
      if (options?.upsert) {
        const id = String(filter._id ?? crypto.randomUUID())
        const newDoc: Record<string, unknown> = { _id: id }
        applyUpdate(newDoc, update, true)
        store!.set(id, newDoc)
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: id }
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null }
    },
  }

  return mock as unknown as Collection<TSchema>
}

function getMockDb(): Db {
  return {
    collection: <TSchema extends Document>(name: string) => getMockCollection<TSchema>(name),
  } as unknown as Db
}

export async function getMongoDb(): Promise<Db> {
  const uri = process.env.MONGODB_URI
  if (!uri) {
    console.warn('[AI Studio] MONGODB_URI not configured — using in-memory mock database')
    return getMockDb()
  }

  try {
    let clientPromise = globalThis.mongoClientPromise ?? localMongoClientPromise
    if (!clientPromise) {
      clientPromise = new MongoClient(uri, {
        serverSelectionTimeoutMS: 3000,
        connectTimeoutMS: 3000,
      }).connect()
      localMongoClientPromise = clientPromise
      if (process.env.NODE_ENV !== 'production') {
        globalThis.mongoClientPromise = clientPromise
      }
    }

    return (await clientPromise).db()
  } catch (error) {
    localMongoClientPromise = undefined
    globalThis.mongoClientPromise = undefined
    console.warn('[AI Studio] MongoDB not connected — using in-memory mock database:', error instanceof Error ? error.message : error)
    return getMockDb()
  }
}
