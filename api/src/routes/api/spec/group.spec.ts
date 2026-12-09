import { Express } from 'express'
import mongoose, { Mongoose } from 'mongoose'
import { MongoMemoryServer } from 'mongodb-memory-server'
import request from 'supertest'
import appPromise from '../../../app'
import { UserController, GroupController } from '../../../controllers/'
import {
  generateAccessToken,
  saveTokensInDB,
  AuthProviderType
} from '../../../utils'
import Group, { PUBLIC_GROUP_NAME } from '../../../model/Group'
import User from '../../../model/User'
import { randomBytes } from 'crypto'

const clientId = 'someclientID'
const adminUser = {
  displayName: 'Test Admin',
  username: 'testAdminUsername',
  password: '12345678',
  isAdmin: true,
  isActive: true
}
const user = {
  displayName: 'Test User',
  username: 'testUsername',
  password: '87654321',
  isAdmin: false,
  isActive: true
}

const group = {
  name: 'dcgroup1',
  description: 'DC group for testing purposes.'
}

const PUBLIC_GROUP = {
  name: PUBLIC_GROUP_NAME,
  description:
    'A special group that can be used to bypass authentication for particular routes.'
}

const userController = new UserController()
const groupController = new GroupController()

describe('group', () => {
  let app: Express
  let con: Mongoose
  let mongoServer: MongoMemoryServer
  let adminAccessToken: string

  beforeAll(async () => {
    app = await appPromise

    mongoServer = await MongoMemoryServer.create()
    con = await mongoose.connect(mongoServer.getUri())

    adminAccessToken = await generateSaveTokenAndCreateUser()
  })

  afterAll(async () => {
    await con.connection.dropDatabase()
    await con.connection.close()
    await mongoServer.stop()
  })

  describe('create', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with new group', async () => {
      const res = await request(app)
        .post('/SASjsApi/group')
        .auth(adminAccessToken, { type: 'bearer' })
        .send(group)
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([])
    })

    it('should respond with Conflict when group already exists with same name', async () => {
      await groupController.createGroup(group)

      const res = await request(app)
        .post('/SASjsApi/group')
        .auth(adminAccessToken, { type: 'bearer' })
        .send(group)
        .expect(409)

      expect(res.text).toEqual('Group name already exists.')
      expect(res.body).toEqual({})
    })

    it('should respond with Bad Request when group name does not match the group name schema', async () => {
      const res = await request(app)
        .post('/SASjsApi/group')
        .auth(adminAccessToken, { type: 'bearer' })
        .send({ ...group, name: 'Wrong Group Name' })
        .expect(400)

      expect(res.text).toEqual(
        '"name" must only contain alpha-numeric characters'
      )
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized if access token is not present', async () => {
      const res = await request(app).post('/SASjsApi/group').send().expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized if access token is not of an admin account', async () => {
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'create' + user.username
      })

      const res = await request(app)
        .post('/SASjsApi/group')
        .auth(accessToken, { type: 'bearer' })
        .send()
        .expect(401)

      expect(res.text).toEqual('Admin account required')
      expect(res.body).toEqual({})
    })

    it('should respond with Bad Request if name is missing', async () => {
      const res = await request(app)
        .post('/SASjsApi/group')
        .auth(adminAccessToken, { type: 'bearer' })
        .send({
          ...group,
          name: undefined
        })
        .expect(400)

      expect(res.text).toEqual(`"name" is required`)
      expect(res.body).toEqual({})
    })
  })

  describe('delete', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with OK when admin user requests', async () => {
      const dbGroup = await groupController.createGroup(group)

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.headers['content-type']).toMatch(/^text\/html/)
      expect(res.text).toBe('Group Deleted!')
    })

    it(`should delete group's reference from users' groups array`, async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser1 = await userController.createUser({
        ...user,
        username: 'deletegroup1'
      })
      const dbUser2 = await userController.createUser({
        ...user,
        username: 'deletegroup2'
      })

      await groupController.addUserToGroup(dbGroup.uid, dbUser1.uid)
      await groupController.addUserToGroup(dbGroup.uid, dbUser2.uid)

      await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      const res1 = await request(app)
        .get(`/SASjsApi/user/${dbUser1.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res1.body.groups).toEqual([])

      const res2 = await request(app)
        .get(`/SASjsApi/user/${dbUser2.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res2.body.groups).toEqual([])
    })

    it('should respond with Not Found if groupId is incorrect', async () => {
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .delete(`/SASjsApi/group/${hexValue}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('Group not found.')
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized when access token is not present', async () => {
      const res = await request(app)
        .delete('/SASjsApi/group/1234')
        .send()
        .expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized when access token is not of an admin account', async () => {
      const dbGroup = await groupController.createGroup(group)
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'delete' + user.username
      })

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}`)
        .auth(accessToken, { type: 'bearer' })
        .send()
        .expect(401)

      expect(res.text).toEqual('Admin account required')
      expect(res.body).toEqual({})
    })
  })

  describe('get', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with group', async () => {
      const { uid } = await groupController.createGroup(group)

      const res = await request(app)
        .get(`/SASjsApi/group/${uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([])
    })

    it('should respond with group when access token is not of an admin account', async () => {
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'get' + user.username
      })

      const { uid } = await groupController.createGroup(group)

      const res = await request(app)
        .get(`/SASjsApi/group/${uid}`)
        .auth(accessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([])
    })

    it('should respond with Unauthorized if access token is not present', async () => {
      const res = await request(app)
        .get('/SASjsApi/group/1234')
        .send()
        .expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })

    it('should respond with Not Found if groupId is incorrect', async () => {
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .get(`/SASjsApi/group/${hexValue}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('Group not found.')
      expect(res.body).toEqual({})
    })

    describe('by group name', () => {
      it('should respond with group', async () => {
        const { name } = await groupController.createGroup(group)

        const res = await request(app)
          .get(`/SASjsApi/group/by/groupname/${name}`)
          .auth(adminAccessToken, { type: 'bearer' })
          .send()
          .expect(200)

        expect(res.body.uid).toBeTruthy()
        expect(res.body.name).toEqual(group.name)
        expect(res.body.description).toEqual(group.description)
        expect(res.body.isActive).toEqual(true)
        expect(res.body.users).toEqual([])
      })

      it('should respond with group when access token is not of an admin account', async () => {
        const accessToken = await generateSaveTokenAndCreateUser({
          ...user,
          username: 'getbyname' + user.username
        })

        const { name } = await groupController.createGroup(group)

        const res = await request(app)
          .get(`/SASjsApi/group/by/groupname/${name}`)
          .auth(accessToken, { type: 'bearer' })
          .send()
          .expect(200)

        expect(res.body.uid).toBeTruthy()
        expect(res.body.name).toEqual(group.name)
        expect(res.body.description).toEqual(group.description)
        expect(res.body.isActive).toEqual(true)
        expect(res.body.users).toEqual([])
      })

      it('should find a group whatever case the name is typed in', async () => {
        // creation keeps the case it was given, and the lookup folds it: one
        // rule for "this label", not one on write and another on read
        const name = 'CaseGroup' + Date.now().toString().slice(-4)
        await groupController.createGroup({ ...group, name })

        const res = await request(app)
          .get(`/SASjsApi/group/by/groupname/${name.toUpperCase()}`)
          .auth(adminAccessToken, { type: 'bearer' })
          .send()
          .expect(200)

        expect(res.body.name).toEqual(name)
      })

      it('should respond with Unauthorized if access token is not present', async () => {
        const res = await request(app)
          .get('/SASjsApi/group/by/groupname/dcgroup')
          .send()
          .expect(401)

        expect(res.text).toEqual('Unauthorized')
        expect(res.body).toEqual({})
      })

      it('should respond with Not Found if groupname is incorrect', async () => {
        const res = await request(app)
          .get('/SASjsApi/group/by/groupname/randomCharacters')
          .auth(adminAccessToken, { type: 'bearer' })
          .send()
          .expect(404)

        expect(res.text).toEqual('Group not found.')
        expect(res.body).toEqual({})
      })
    })
  })

  describe('getAll', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with all groups', async () => {
      await groupController.createGroup(group)

      const res = await request(app)
        .get('/SASjsApi/group')
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body).toEqual([
        {
          uid: expect.anything(),
          name: group.name,
          description: group.description
        }
      ])
    })

    it('should respond with all groups when access token is not of an admin account', async () => {
      await groupController.createGroup(group)
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'getAllrandomUser'
      })

      const res = await request(app)
        .get('/SASjsApi/group')
        .auth(accessToken, { type: 'bearer' })
        .send(user)
        .expect(200)

      expect(res.body).toEqual([
        {
          uid: expect.anything(),
          name: group.name,
          description: group.description
        }
      ])
    })

    it('should respond with Unauthorized if access token is not present', async () => {
      const res = await request(app).get('/SASjsApi/group').send().expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })
  })

  describe('AddUser', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with group having new user in it', async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await userController.createUser(user)

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([
        {
          uid: expect.anything(),
          username: user.username,
          displayName: user.displayName
        }
      ])
    })

    it(`should add group to user's groups array`, async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await userController.createUser({
        ...user,
        username: 'addUserToGroup'
      })

      await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      const res = await request(app)
        .get(`/SASjsApi/user/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.groups).toEqual([
        {
          uid: expect.anything(),
          name: group.name,
          description: group.description
        }
      ])
    })

    it('should respond with group without duplicating user', async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await userController.createUser({
        ...user,
        username: 'addUserRandomUser'
      })
      await groupController.addUserToGroup(dbGroup.uid, dbUser.uid)

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([
        {
          uid: expect.anything(),
          username: 'addUserRandomUser',
          displayName: user.displayName
        }
      ])
    })

    it('should respond with Unauthorized if access token is not present', async () => {
      const res = await request(app)
        .post('/SASjsApi/group/123/123')
        .send()
        .expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized if access token is not of an admin account', async () => {
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'addUser' + user.username
      })

      const res = await request(app)
        .post('/SASjsApi/group/123/123')
        .auth(accessToken, { type: 'bearer' })
        .send()
        .expect(401)

      expect(res.text).toEqual('Admin account required')
      expect(res.body).toEqual({})
    })

    it('should respond with Not Found if groupId is incorrect', async () => {
      const hexValue = randomBytes(12).toString('hex')
      const userUid = randomBytes(12).toString('hex')

      const res = await request(app)
        .post(`/SASjsApi/group/${hexValue}/${userUid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('Group not found.')
      expect(res.body).toEqual({})
    })

    it('should respond with Bad Request if userId is not a valid uid', async () => {
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .post(`/SASjsApi/group/${hexValue}/123`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(400)

      expect(res.body).toEqual({})
    })

    it('should respond with Not Found if userId is incorrect', async () => {
      const dbGroup = await groupController.createGroup(group)
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${hexValue}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('User not found.')
      expect(res.body).toEqual({})
    })

    it('should respond with Bad Request when adding user to Public group', async () => {
      const dbGroup = await groupController.createGroup(PUBLIC_GROUP)
      const dbUser = await userController.createUser({
        ...user,
        username: 'publicUser'
      })

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(400)

      expect(res.text).toEqual(
        `Can't add/remove user to '${PUBLIC_GROUP_NAME}' group.`
      )
    })

    it('should respond with Method Not Allowed if group is created by an external authProvider', async () => {
      const dbGroup = await Group.create({
        ...group,
        authProvider: AuthProviderType.LDAP
      })
      const dbUser = await userController.createUser({
        ...user,
        username: 'ldapGroupUser'
      })

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(405)

      expect(res.text).toEqual(
        `Can't add/remove user to group created by external auth provider.`
      )
    })

    it('should respond with Method Not Allowed if user is created by an external authProvider', async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await User.create({
        ...user,
        username: 'ldapUser',
        authProvider: AuthProviderType.LDAP
      })

      const res = await request(app)
        .post(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(405)

      expect(res.text).toEqual(
        `Can't add/remove user to group created by external auth provider.`
      )
    })
  })

  describe('RemoveUser', () => {
    afterEach(async () => {
      await deleteAllGroups()
    })

    it('should respond with group having user removed from it', async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await userController.createUser({
        ...user,
        username: 'removeUserRandomUser'
      })
      await groupController.addUserToGroup(dbGroup.uid, dbUser.uid)

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.uid).toBeTruthy()
      expect(res.body.name).toEqual(group.name)
      expect(res.body.description).toEqual(group.description)
      expect(res.body.isActive).toEqual(true)
      expect(res.body.users).toEqual([])
    })

    it(`should remove group from user's groups array`, async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await userController.createUser({
        ...user,
        username: 'removeGroupFromUser'
      })
      await groupController.addUserToGroup(dbGroup.uid, dbUser.uid)

      await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      const res = await request(app)
        .get(`/SASjsApi/user/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(200)

      expect(res.body.groups).toEqual([])
    })

    it('should respond with Method Not Allowed if group is created by an external authProvider', async () => {
      const dbGroup = await Group.create({
        ...group,
        authProvider: AuthProviderType.LDAP
      })
      const dbUser = await userController.createUser({
        ...user,
        username: 'removeLdapGroupUser'
      })

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(405)

      expect(res.text).toEqual(
        `Can't add/remove user to group created by external auth provider.`
      )
    })

    it('should respond with Method Not Allowed if user is created by an external authProvider', async () => {
      const dbGroup = await groupController.createGroup(group)
      const dbUser = await User.create({
        ...user,
        username: 'removeLdapUser',
        authProvider: AuthProviderType.LDAP
      })

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}/${dbUser.uid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(405)

      expect(res.text).toEqual(
        `Can't add/remove user to group created by external auth provider.`
      )
    })

    it('should respond with Unauthorized if access token is not present', async () => {
      const res = await request(app)
        .delete('/SASjsApi/group/123/123')
        .send()
        .expect(401)

      expect(res.text).toEqual('Unauthorized')
      expect(res.body).toEqual({})
    })

    it('should respond with Unauthorized if access token is not of an admin account', async () => {
      const accessToken = await generateSaveTokenAndCreateUser({
        ...user,
        username: 'removeUser' + user.username
      })

      const res = await request(app)
        .delete('/SASjsApi/group/123/123')
        .auth(accessToken, { type: 'bearer' })
        .send()
        .expect(401)

      expect(res.text).toEqual('Admin account required')
      expect(res.body).toEqual({})
    })

    it('should respond with Not Found if groupId is incorrect', async () => {
      const hexValue = randomBytes(12).toString('hex')
      const userUid = randomBytes(12).toString('hex')

      const res = await request(app)
        .delete(`/SASjsApi/group/${hexValue}/${userUid}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('Group not found.')
      expect(res.body).toEqual({})
    })

    it('should respond with Bad Request if userId is not a valid uid', async () => {
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .delete(`/SASjsApi/group/${hexValue}/123`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(400)

      expect(res.body).toEqual({})
    })

    it('should respond with Not Found if userId is incorrect', async () => {
      const dbGroup = await groupController.createGroup(group)
      const hexValue = randomBytes(12).toString('hex')

      const res = await request(app)
        .delete(`/SASjsApi/group/${dbGroup.uid}/${hexValue}`)
        .auth(adminAccessToken, { type: 'bearer' })
        .send()
        .expect(404)

      expect(res.text).toEqual('User not found.')
      expect(res.body).toEqual({})
    })
  })
})

const generateSaveTokenAndCreateUser = async (
  someUser?: any
): Promise<string> => {
  const dbUser = await userController.createUser(someUser ?? adminUser)

  return generateAndSaveToken(dbUser.uid)
}

const generateAndSaveToken = async (userId: string) => {
  const adminAccessToken = generateAccessToken({
    clientId,
    userId
  })
  await saveTokensInDB(userId, clientId, adminAccessToken, 'refreshToken')
  return adminAccessToken
}

const deleteAllGroups = async () => {
  const { collections } = mongoose.connection
  const collection = collections['groups']
  await collection.deleteMany({})
}
