import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRefusal } from '../src/refusal.mjs';

test('the app’s refusals are recognised, alone or among a page’s other words', () => {
  for (const s of [
    'Your role does not allow you to view purchasing. Ask your company admin.',
    'Trial balance Your role does not allow you to view reports. Ask your company admin. Download',
    'Your role does not allow you to see the team. Ask your company admin.',
    'Your role does not allow adding files here.',
    'Only the company owner can connect online payments',
    'Only the company owner can change the stages.',
    'Only the company owner, or someone who can change company settings, can bring in data.',
    'Only the owner links or unlinks someone’s sign-in, because it decides whose pay is their own. Ask the owner.',
    'Only people allowed to approve petty cash can do this. Ask the owner.',
    'Only your company’s owners and admins can change the look.',
    'Your role doesn’t include payroll. Ask your company admin.',
    'Your role doesn’t include petty cash. Ask your company admin.',
    'Your role can’t make what this step brings in. Ask the company owner.',
    'New request Your role can’t raise requests. Ask your company admin if you need to.',
    'My requests Your role does not show clients’ requests, and none is assigned to you.',
    'You can see bills but not record them.',
    'You can’t see payments',
    'My tasks Task was not found',
    'Purchase order was not found',
    'That pay run was not found',
    'Not linked yet Your account isn’t linked to an employee record here. Ask whoever looks after HR to link it.',
  ]) assert.equal(isRefusal(s), true, s);
});

test('words that only look like a refusal are not one', () => {
  for (const s of [
    'Add task ',
    'Assign an owner',
    'Task due',
    'Owner',
    'Project owner Olive Owner Add task Due date',
    'Ask your accountant if you are not sure.',
    'Ask a question',
    'Only the name and start date are needed now.',
    'Only their own tasks, time, claims and record.',
    'Paying bills needs payment approval rights. Ask the owner.',
    'Show only the overdue invoices',
    'Invoiced but not yet paid',
    '',
  ]) assert.equal(isRefusal(s), false, s);
});
