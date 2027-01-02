import { PROGRAM_ID } from '@kamino-finance/klend-sdk'
import type { Instruction } from '@solana/kit'
import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from '@solana-program/compute-budget'

const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
const FLASH_BORROW_DISCRIMINATOR = Uint8Array.from([135, 231, 52, 167, 7, 52, 212, 193])
const FLASH_REPAY_DISCRIMINATOR = Uint8Array.from([185, 117, 0, 203, 96, 245, 180, 186])

function hasDiscriminator(instruction: Instruction, discriminator: Uint8Array) {
  return (
    String(instruction?.programAddress) === String(PROGRAM_ID) &&
    instruction.data instanceof Uint8Array &&
    instruction.data.length >= discriminator.length &&
    discriminator.every((byte, index) => instruction.data![index] === byte)
  )
}

function flashInstructionIndexes(instructions: readonly Instruction[]) {
  const borrowIndexes: number[] = []
  const repayIndexes: number[] = []
  instructions.forEach((instruction, index) => {
    if (hasDiscriminator(instruction, FLASH_BORROW_DISCRIMINATOR)) borrowIndexes.push(index)
    if (hasDiscriminator(instruction, FLASH_REPAY_DISCRIMINATOR)) repayIndexes.push(index)
  })
  return { borrowIndexes, repayIndexes }
}

export function isAssociatedTokenCreate(instruction: Instruction) {
  return (
    String(instruction?.programAddress) === ASSOCIATED_TOKEN_PROGRAM &&
    instruction.data?.[0] === 1 &&
    typeof instruction.accounts?.[1]?.address === 'string'
  )
}

// Rebase the installed SDK flash-repay instruction index after composition (setup deduplicated first).
export function composeAtomicOpenInstructions(
  acquisitionInstructions: Instruction[],
  sdkOpenInstructions: Instruction[],
  existingTokenAccounts: Set<string> = new Set(),
) {
  if (
    !Array.isArray(acquisitionInstructions) ||
    !Array.isArray(sdkOpenInstructions) ||
    !(existingTokenAccounts instanceof Set)
  ) {
    throw new TypeError('Atomic open instructions must be arrays and existing token accounts must be a Set.')
  }
  const sdkFlash = flashInstructionIndexes(sdkOpenInstructions)
  if (sdkFlash.borrowIndexes.length || sdkFlash.repayIndexes.length) {
    if (sdkFlash.borrowIndexes.length !== 1 || sdkFlash.repayIndexes.length !== 1) {
      throw new Error('SDK Multiply open must contain exactly one flash borrow and repay instruction.')
    }
    const originalRepay = sdkOpenInstructions[sdkFlash.repayIndexes[0]]
    if (
      !(originalRepay.data instanceof Uint8Array) ||
      originalRepay.data.length <= 16 ||
      originalRepay.data[16] !== sdkFlash.borrowIndexes[0]
    ) {
      throw new Error('SDK flash repay instruction does not point to its borrow instruction before composition.')
    }
  }

  const allInstructions = [...acquisitionInstructions, ...sdkOpenInstructions]
  const computeBudget: Instruction[] = []
  const seenComputeBudget = new Set()
  for (const instruction of allInstructions) {
    if (String(instruction?.programAddress) !== COMPUTE_BUDGET_PROGRAM_ADDRESS) continue
    const identity = JSON.stringify({
      accounts: instruction.accounts ?? [],
      data: Buffer.from((instruction.data as Uint8Array) ?? []).toString('hex'),
    })
    if (seenComputeBudget.has(identity)) continue
    seenComputeBudget.add(identity)
    computeBudget.push(instruction)
  }

  const setup: Instruction[] = []
  const seenTokenAccounts = new Set([...existingTokenAccounts].map(String))
  for (const instruction of allInstructions) {
    if (!isAssociatedTokenCreate(instruction)) continue
    const tokenAccount = String(instruction.accounts![1].address)
    if (seenTokenAccounts.has(tokenAccount)) continue
    seenTokenAccounts.add(tokenAccount)
    setup.push(instruction)
  }
  const economic = allInstructions.filter(
    (instruction) =>
      String(instruction?.programAddress) !== COMPUTE_BUDGET_PROGRAM_ADDRESS && !isAssociatedTokenCreate(instruction),
  )
  const composed = [...computeBudget, ...setup, ...economic]
  if (
    sdkFlash.borrowIndexes.length &&
    (flashInstructionIndexes(composed).borrowIndexes.length !== 1 ||
      flashInstructionIndexes(composed).repayIndexes.length !== 1)
  ) {
    throw new Error('Composed Multiply open lost its flash borrow or repay instruction.')
  }
  return pointFlashRepayAtBorrow(composed)
}

// Kamino's flash repay names its borrow by instruction index, so it is re-pointed on the final list, after anything is
// added in front (the compute-budget instructions compile adds). Lists without exactly one flash loan pass unchanged.
export function pointFlashRepayAtBorrow(instructions: Instruction[]) {
  const { borrowIndexes, repayIndexes } = flashInstructionIndexes(instructions)
  if (borrowIndexes.length !== 1 || repayIndexes.length !== 1) return instructions
  const [borrowInstructionIndex] = borrowIndexes
  const [repayInstructionIndex] = repayIndexes
  if (borrowInstructionIndex >= repayInstructionIndex || borrowInstructionIndex > 255) {
    throw new Error('Composed Multiply open has an invalid flash-loan instruction order.')
  }
  const out = [...instructions]
  const data = Uint8Array.from(out[repayInstructionIndex].data!)
  data[16] = borrowInstructionIndex
  out[repayInstructionIndex] = { ...out[repayInstructionIndex], data }
  return out
}
