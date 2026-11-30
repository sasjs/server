import type { Request } from 'express'
import { dispatchViya } from '@sasjs/api'
import { ModeType } from '../../../utils'
import { viyaServices } from '../services'

test('SYSJOBID mock is desktop-only and retains session ownership checks', async () => {
  const savedMode = process.env.MODE
  const savedRegistry = process.env.LOCAL_VIYA_JS_JOBS
  const req = {
    protocol: 'http',
    get: () => 'localhost:9347',
    socket: { remoteAddress: '127.0.0.1' }
  } as unknown as Request
  try {
    process.env.MODE = ModeType.Desktop
    process.env.LOCAL_VIYA_JS_JOBS = JSON.stringify({
      '/Public/bridge/capture': '/Public/bridge/capture.js'
    })
    const services = viyaServices(req)
    expect(services.viya?.mockSysjobid).toBe(true)
    const alice = { userId: 'alice', ownerId: 'alice-id', clientId: 'test' }
    const bob = { userId: 'bob', ownerId: 'bob-id', clientId: 'test' }
    const contexts: any = await dispatchViya(
      services,
      'GET',
      '/compute/contexts',
      { subject: alice }
    )
    expect(contexts.status).toBe(200)
    const created: any = await dispatchViya(
      services,
      'POST',
      `/compute/contexts/${contexts.body.items[0].id}/sessions`,
      { subject: alice, body: {} }
    )
    expect(created.status).toBe(201)
    const path = `/compute/sessions/${created.body.id}/variables/SYSJOBID`
    const own: any = await dispatchViya(services, 'GET', path, {
      subject: alice
    })
    expect(own.status).toBe(200)
    expect(own.body.value).toBe(`mock-${created.body.id}`)
    expect(
      (await dispatchViya(services, 'GET', path, { subject: bob })).status
    ).toBe(404)
    expect(
      (
        await dispatchViya(
          services,
          'GET',
          '/compute/sessions/unknown/variables/SYSJOBID',
          { subject: alice }
        )
      ).status
    ).toBe(404)
    expect(
      (await dispatchViya(services, 'GET', path, { token: 'invalid' })).status
    ).toBe(401)
    process.env.MODE = ModeType.Server
    const serverServices = viyaServices(req)
    expect(serverServices.viya?.mockSysjobid).toBeUndefined()
    expect(
      (await dispatchViya(serverServices, 'GET', path, { subject: alice }))
        .status
    ).toBe(501)
  } finally {
    if (savedMode === undefined) delete process.env.MODE
    else process.env.MODE = savedMode
    if (savedRegistry === undefined) delete process.env.LOCAL_VIYA_JS_JOBS
    else process.env.LOCAL_VIYA_JS_JOBS = savedRegistry
  }
})
