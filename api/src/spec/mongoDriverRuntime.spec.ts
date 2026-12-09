import mongoose from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'

it('negotiates a real MongoDB connection with driver metadata', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = new mongoose.mongo.MongoClient(mongo.getUri(), {
    serverSelectionTimeoutMS: 3000
  })
  try {
    await client.connect()
    await client.db().collection('runtime_probe').insertOne({ value: 'ok' })
    expect(
      await client.db().collection('runtime_probe').findOne({ value: 'ok' })
    ).not.toBeNull()
  } finally {
    await client.close()
    await mongo.stop()
  }
}, 30000)
