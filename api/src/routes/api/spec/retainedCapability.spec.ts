import express from 'express'
import request from 'supertest'
import { RunTimeType } from '../../../utils'
import codeRouter from '../code'

describe('retained session capability', () => {
  const app = express().use('/code', codeRouter)
  const oldRuntimes = process.runTimes
  const oldPath = process.sasLoc
  const oldNodePath = process.nodeLoc
  afterEach(() => {
    process.runTimes = oldRuntimes
    process.sasLoc = oldPath
    process.nodeLoc = oldNodePath
  })

  it('reports JS capability independently when only Node is configured', async () => {
    process.runTimes = [RunTimeType.JS]
    process.sasLoc = undefined
    process.nodeLoc = process.execPath
    const res = await request(app).get('/code/retained-session').expect(200)
    const available = process.platform !== 'win32'
    expect(res.body).toEqual({
      available,
      runtimes: { sas: false, js: available }
    })
  })

  it('reports SAS capability independently when only SAS is configured', async () => {
    process.runTimes = [RunTimeType.SAS]
    process.sasLoc = '/not-used'
    process.nodeLoc = undefined
    const res = await request(app).get('/code/retained-session').expect(200)
    const available = process.platform !== 'win32'
    expect(res.body).toEqual({
      available,
      runtimes: { sas: available, js: false }
    })
  })
})
