export type User = {
  id: string
  name: string
  email: string
  created_at: string
}

export type TokenResponse = {
  access_token: string
  token_type: 'bearer'
  expires_in: number
}
