import os from 'os'
import mongoose from 'mongoose'
import { connectDB } from '../connectDB'
import { seedDB } from '../seedDB'

jest.mock('../seedDB', () => ({ seedDB: jest.fn() }))

describe('connectDB', () => {
  it('supplies the Node os adapter to the MongoDB driver', async () => {
    const connect = jest.spyOn(mongoose, 'connect').mockResolvedValue(mongoose)
    const url = 'mongodb://127.0.0.1:27017/adapter-test'
    const previous = process.env.DB_CONNECT
    const logger = process.logger
    process.logger = { success: jest.fn() } as any
    process.env.DB_CONNECT = url
    try {
      await connectDB()
      expect(connect).toHaveBeenCalledWith(url, { runtimeAdapters: { os } })
      expect(seedDB).toHaveBeenCalled()
    } finally {
      connect.mockRestore()
      process.logger = logger
      if (previous === undefined) delete process.env.DB_CONNECT
      else process.env.DB_CONNECT = previous
    }
  })
})
