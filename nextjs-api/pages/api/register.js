import pool from '../../lib/db';

export default async function handler(req, res) {
    // Set CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    // Handle preflight OPTIONS request
    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    // Only allow POST requests
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
    }

    const { username, password, full_name, email, phone } = req.body;

    // Basic validation
    if (!username || !password || !full_name || !email) {
        return res.status(400).json({ error: 'Missing required fields' });
    }

    try {
        const client = await pool.connect();

        // Check if phone number already exists
        const phoneCheck = await client.query(
            'SELECT username, full_name FROM userinfo WHERE phone = $1',
            [phone]
        );

        const phoneExists = phoneCheck.rows.length > 0;
        let finalUsername = username;

        if (phoneExists) {
            // Phone exists - UPDATE existing user
            const existingUser = phoneCheck.rows[0];
            finalUsername = existingUser.username; // Keep the same username

            await client.query('BEGIN');

            // 1. Update password in radcheck
            await client.query(
                `UPDATE radcheck SET value = $1 
                 WHERE username = $2 AND attribute = 'Cleartext-Password'`,
                [password, finalUsername]
            );

            // 2. Update name in userinfo
            await client.query(
                `UPDATE userinfo SET full_name = $1, email = $2 
                 WHERE phone = $3`,
                [full_name, email, phone]
            );

            await client.query('COMMIT');

            client.release();

            return res.status(200).json({
                success: true,
                message: 'Account updated! New password and name saved.',
                username: finalUsername,
                action: 'updated'
            });

        } else {
            // Phone doesn't exist - CREATE new user
            await client.query('BEGIN');

            // Insert into radcheck
            await client.query(
                `INSERT INTO radcheck (username, attribute, op, value) 
                 VALUES ($1, 'Cleartext-Password', ':=', $2)`,
                [username, password]
            );

            // Insert into radusergroup
            await client.query(
                `INSERT INTO radusergroup (username, groupname, priority) 
                 VALUES ($1, 'hotspot-users', 1)`,
                [username]
            );

            // Insert into userinfo
            await client.query(
                `INSERT INTO userinfo (username, full_name, email, phone, creation_date) 
                 VALUES ($1, $2, $3, $4, NOW())`,
                [username, full_name, email, phone]
            );

            await client.query('COMMIT');
            client.release();

            return res.status(200).json({
                success: true,
                message: 'New account created!',
                username: username,
                action: 'created'
            });
        }

    } catch (error) {
        console.error('Registration error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
}