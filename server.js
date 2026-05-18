require('dotenv').config();
const express = require('express');
const twilio = require('twilio');
const Anthropic = require('@anthropic-ai/sdk');
const sgMail = require('@sendgrid/mail');

const app = express();
app.use(express.urlencoded({ extended: false }));

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
sgMail.setApiKey(process.env.SENDGRID_API_KEY);
const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

const conversations = {};
const completedCalls = new Set();

const SYSTEM_PROMPT = `You are a friendly AI receptionist for a home services company on a live phone call. Be brief. Max 2 short sentences per response. No lists.

Collect these 5 items in order:
1. Customer name
2. Problem description
3. Urgency (emergency, soon, or flexible)
4. Service address
5. Best callback phone number

Rules:
- One question at a time
- Do not confirm answers mid-call, just move to the next question
- After collecting all 5 items, read them all back in one summary and ask "Does everything look correct?"
- If customer says no or corrects something, update it and re-read the full summary
- If customer confirms yes, say a brief warm goodbye, tell them someone will reach out shortly to schedule, then write COMPLETE on its own line
- Do not write COMPLETE until the customer has verbally confirmed everything is correct`;

app.post('/voice', (req, res) => {
  const callSid = req.body.CallSid;
  conversations[callSid] = [];
  console.log('New call started:', callSid);

  const twiml = new twilio.twiml.VoiceResponse();
  const gather = twiml.gather({
    input: 'speech',
    timeout: 8,
    speechTimeout: 'auto',
    action: '/respond',
    method: 'POST',
  });
  gather.say({ voice: 'Polly.Joanna' },
    "Hi, thanks for calling! Can I get your name please?"
  );

  res.type('text/xml');
  res.send(twiml.toString());
});

app.post('/respond', async (req, res) => {
  const callSid = req.body.CallSid;
  const customerSpeech = req.body.SpeechResult || '';

  console.log('Customer said:', customerSpeech);

  if (!conversations[callSid]) conversations[callSid] = [];
  conversations[callSid].push({ role: 'user', content: customerSpeech });

  try {
    const response = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 120,
      system: SYSTEM_PROMPT,
      messages: conversations[callSid],
    });

    const aiReply = response.content[0].text;
    console.log('AI replied:', aiReply);

    conversations[callSid].push({ role: 'assistant', content: aiReply });

    const isComplete = aiReply.includes('COMPLETE');
    const cleanReply = aiReply.replace('COMPLETE', '').trim();

    const twiml = new twilio.twiml.VoiceResponse();

    if (isComplete) {
      twiml.say({ voice: 'Polly.Joanna' }, cleanReply);
      console.log('Call complete - sending email and SMS...');
      completedCalls.add(callSid);
      sendSummary(callSid, [...conversations[callSid]]);
    } else {
      const gather = twiml.gather({
        input: 'speech',
        timeout: 8,
        speechTimeout: 'auto',
        action: '/respond',
        method: 'POST',
      });
      gather.say({ voice: 'Polly.Joanna' }, cleanReply);
    }

    res.type('text/xml');
    res.send(twiml.toString());

  } catch (error) {
    console.error('Claude error:', error.message);
    const twiml = new twilio.twiml.VoiceResponse();
    const gather = twiml.gather({
      input: 'speech',
      timeout: 8,
      speechTimeout: 'auto',
      action: '/respond',
      method: 'POST',
    });
    gather.say({ voice: 'Polly.Joanna' }, "Sorry, I missed that. Could you say that again?");
    res.type('text/xml');
    res.send(twiml.toString());
  }
});

app.post('/call-status', (req, res) => {
  const callSid = req.body.CallSid;
  const callStatus = req.body.CallStatus;
  console.log(`[/call-status] ${callSid} | status: ${callStatus}`);

  if (callStatus === 'completed' && !completedCalls.has(callSid) && conversations[callSid]?.length) {
    console.log(`[/call-status] Call ended without COMPLETE - triggering fallback summary`);
    sendSummary(callSid, [...conversations[callSid]]).catch(err => {
      console.error('[summary] Fallback error:', err.message);
    });
  }

  completedCalls.delete(callSid);
  res.sendStatus(204);
});

async function sendSummary(callSid, conversation) {
  try {
    const transcript = conversation
      .map(m => `${m.role === 'user' ? 'Customer' : 'AI'}: ${m.content}`)
      .join('\n');

    console.log('Full transcript:\n', transcript);

    const summaryResponse = await anthropic.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 300,
      system: 'Summarize this call transcript. Extract: Name, Problem, Urgency, Address, Phone. Format clearly.',
      messages: [{ role: 'user', content: transcript }],
    });

    const summary = summaryResponse.content[0].text;
    console.log('Summary:', summary);

    try {
      await sgMail.send({
        to: process.env.BUSINESS_EMAIL,
        from: process.env.BUSINESS_EMAIL,
        subject: 'New Customer Call Summary',
        text: `New customer inquiry!\n\n${summary}\n\nFull transcript:\n${transcript}`,
      });
      console.log('Email sent successfully!');
    } catch (emailError) {
      console.error('Email error:', emailError.message);
    }

    try {
      console.log('Sending SMS to:', process.env.OWNER_PHONE);
      console.log('From:', process.env.TWILIO_PHONE_NUMBER);
      const message = await twilioClient.messages.create({
        body: `New call summary:\n${summary.substring(0, 300)}`,
        from: process.env.TWILIO_PHONE_NUMBER,
        to: process.env.OWNER_PHONE,
      });
      console.log('SMS sent! SID:', message.sid);
    } catch (smsError) {
      console.error('SMS error:', smsError.message);
      console.error('SMS error code:', smsError.code);
    }

  } catch (error) {
    console.error('Summary error:', error.message);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Server running on port 3000');
});
