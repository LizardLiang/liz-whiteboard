import { describe, expect, it } from 'vitest'

import { socketIoDevPort } from './dev-ports'

describe('socketIoDevPort', () => {
  it('defaults to 3010', () => {
    expect(socketIoDevPort({})).toBe(3010)
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: '' })).toBe(3010)
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: 'abc' })).toBe(3010)
    for (const bad of ['-5', '1.5', 'Infinity', '0', '70000'])
      expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: bad })).toBe(3010)
  })

  it('reads the variable', () => {
    expect(socketIoDevPort({ SOCKET_IO_DEV_PORT: '3333' })).toBe(3333)
  })
})
