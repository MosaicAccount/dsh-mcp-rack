/** 测试用的最小 HTTP 请求/响应替身：动作路由只用到方法、请求头、异步请求体与两个响应方法。 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * 构造一个只实现异步迭代的请求。
 * @param body - 请求体文本。
 * @param options - 方法与 content-type。
 * @returns 可以直接交给动作路由的请求替身。
 */
export function fakeRequest(
  body: string,
  options: { method?: string; contentType?: string } = {},
): IncomingMessage {
  const req = {
    method: options.method ?? 'POST',
    headers: { 'content-type': options.contentType ?? 'application/json' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(body) },
  }
  return req as unknown as IncomingMessage
}

/**
 * 构造一个记录状态码与响应体的响应。
 * @returns 响应替身，以及读取结果的方法。
 */
export function fakeResponse(): {
  res: ServerResponse
  read: () => { status: number; body: unknown }
} {
  let status = 0
  let text = ''
  const res = {
    writeHead(code: number): unknown {
      status = code
      return res
    },
    end(chunk?: string): void {
      if (typeof chunk === 'string') text = chunk
    },
  }
  return {
    res: res as unknown as ServerResponse,
    read: () => ({ status, body: text === '' ? undefined : JSON.parse(text) as unknown }),
  }
}
