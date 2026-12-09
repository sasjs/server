import os from 'os'
import mongoose from 'mongoose'
import { seedDB } from './seedDB'

export const connectDB = async () => {
  try {
    // pkg cannot resolve the driver's dynamic import of os from bytecode.
    await mongoose.connect(process.env.DB_CONNECT as string, {
      runtimeAdapters: { os }
    })
  } catch (err) {
    throw new Error('Unable to connect to DB!')
  }

  process.logger.success('Connected to DB!')
  return seedDB()
}
