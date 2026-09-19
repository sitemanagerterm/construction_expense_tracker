import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { sendEmail } from "@/lib/email";
import webpush from "@/lib/webpush";

export async function GET(req: Request) {
  // Validate standard Vercel Cron header if needed
  // const authHeader = req.headers.get('authorization');
  // if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
  //   return new Response('Unauthorized', { status: 401 });
  // }

  try {
    const now = new Date();
    const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

    // Find tenants whose subscription has expired
    // AND haven't been notified in the last 2 days
    const expiredTenants = await prisma.tenant.findMany({
      where: {
        subscriptionExpiry: { lt: now },
        OR: [
          { lastExpiryNotificationSent: null },
          { lastExpiryNotificationSent: { lt: twoDaysAgo } }
        ]
      },
      include: {
        users: {
          where: { role: "OWNER" },
          include: { pushSubscriptions: true }
        }
      }
    });

    let emailsSent = 0;
    let pushesSent = 0;

    for (const tenant of expiredTenants) {
      for (const owner of tenant.users) {
        // Send Email
        if (owner.email) {
          const appUrl = process.env.NEXTAUTH_URL || 'http://localhost:3000';
          const logoUrl = `${appUrl}/mysitebook-logo-light.png`;
          
          const premiumHtml = `
            <!DOCTYPE html>
            <html lang="en">
            <head>
              <meta charset="UTF-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0">
              <title>Subscription Expired</title>
              <style>
                body { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f0f3f7; margin: 0; padding: 0; -webkit-font-smoothing: antialiased; }
                .container { max-width: 600px; margin: 40px auto; background-color: #ffffff; border-radius: 12px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.05); overflow: hidden; border: 1px solid #dde3eb; }
                .header { background-color: #0A1121; padding: 32px 40px; text-align: center; border-bottom: 4px solid #F4B63A; }
                .header img { max-height: 48px; margin-bottom: 16px; display: inline-block; }
                .header h1 { color: #ffffff; margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.025em; }
                .content { padding: 40px; color: #334155; line-height: 1.6; font-size: 16px; }
                .content p { margin-top: 0; margin-bottom: 20px; }
                .highlight { background-color: #FEF2F2; padding: 16px 20px; border-radius: 8px; border-left: 4px solid #EF4444; margin-bottom: 24px; font-weight: 500; color: #0f1a28; }
                .button-container { text-align: center; margin-top: 32px; margin-bottom: 16px; }
                .button { display: inline-block; background-color: #F4B63A; color: #0A1121; font-weight: 700; font-size: 16px; text-decoration: none; padding: 14px 32px; border-radius: 8px; transition: background-color 0.2s; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
                .button:hover { background-color: #C3922E; color: #ffffff; }
                .footer { background-color: #f0f3f7; border-top: 1px solid #dde3eb; padding: 24px 40px; text-align: center; color: #64748b; font-size: 14px; }
                .footer a { color: #F4B63A; text-decoration: none; font-weight: 600; }
              </style>
            </head>
            <body>
              <div class="container">
                <div class="header">
                  <img src="${logoUrl}" alt="MySiteBook" />
                  <h1>Subscription Expired</h1>
                </div>
                <div class="content">
                  <p>Dear <strong>${owner.name || 'User'}</strong>,</p>
                  <p>We hope this email finds you well. We are writing to let you know that your subscription has reached the end of its billing cycle.</p>
                  
                  <div class="highlight">
                    Your subscription for <strong>${tenant.name}</strong> expired on ${tenant.subscriptionExpiry?.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.
                  </div>
                  
                  <p>To ensure uninterrupted access to all premium features, project data, and team collaboration tools, please renew your subscription as soon as possible.</p>
                  
                  <div class="button-container">
                    <a href="${appUrl}/expired" class="button" style="color: #0A1121;">Renew Subscription Now</a>
                  </div>
                  
                  <p>If you need any assistance or have questions about your billing, our support team is always here to help.</p>
                </div>
                <div class="footer">
                  <p>&copy; ${new Date().getFullYear()} MySiteBook. All rights reserved.</p>
                  <p>You received this email because you are the owner of ${tenant.name}.</p>
                </div>
              </div>
            </body>
            </html>
          `;

          await sendEmail({
            to: owner.email,
            subject: "Action Required: Your MySiteBook Subscription has Expired",
            html: premiumHtml
          });
          emailsSent++;
        }

        // Send Push Notifications
        for (const sub of owner.pushSubscriptions) {
          try {
            await webpush.sendNotification(
              {
                endpoint: sub.endpoint,
                keys: { p256dh: sub.p256dh, auth: sub.auth }
              },
              JSON.stringify({
                title: "Subscription Expired",
                body: "Your MySiteBook subscription has expired. Please renew to restore access.",
                url: "/expired"
              })
            );
            pushesSent++;
          } catch (pushErr: any) {
            console.error(`Failed to push to endpoint ${sub.endpoint}:`, pushErr);
            // If the subscription is no longer valid (e.g. 410 Gone), remove it
            if (pushErr.statusCode === 410 || pushErr.statusCode === 404) {
              await prisma.pushSubscription.delete({ where: { id: sub.id } });
            }
          }
        }
      }

      // Mark tenant as notified today
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: { lastExpiryNotificationSent: now }
      });
    }

    return NextResponse.json({ success: true, processedTenants: expiredTenants.length, emailsSent, pushesSent });
  } catch (error) {
    console.error("Cron Error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
