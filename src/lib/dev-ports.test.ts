import { describe, expect, it } from 'vitest'

import { socketIoDevPort } from './dev-ports'

describe('socketIoDevPort', () => {
  it('defaults to 3010', () => {
    expect(socketIoDevPort({})).toBe(3010)
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: '' })).toBe(3010)
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: 'abc' })).toBe(3010)
  })

  it('reads the variable', () => {
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: '3333' })).toBe(3333)
  })
})
