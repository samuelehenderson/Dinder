const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');
const recipes = require('./recipes');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });

app.use(express.static(path.join(__dirname, 'public')));

// API endpoint for recipes (used by frontend)
app.get('/api/recipes', function(req, res) {
  var cuisine = req.query.cuisine;
  var speed = req.query.speed;

  var filtered = recipes;
  if (cuisine && cuisine !== 'all') {
    filtered = filtered.filter(function(r) { return r.cuisine.toLowerCase() === cuisine.toLowerCase(); });
  }
  if (speed === 'quick') {
    filtered = filtered.filter(function(r) { return r.time <= 30; });
  } else if (speed === 'slow') {
    filtered = filtered.filter(function(r) { return r.time > 30; });
  }

  // Shuffle
  for (var i = filtered.length - 1; i > 0; i--) {
    var j = Math.floor(Math.random() * (i + 1));
    var tmp = filtered[i]; filtered[i] = filtered[j]; filtered[j] = tmp;
  }

  res.json(filtered);
});

// Get single recipe by ID
app.get('/api/recipe/:id', function(req, res) {
  var r = recipes.find(function(r) { return r.id === parseInt(req.params.id); });
  if (r) res.json(r);
  else res.status(404).json({ error: 'Recipe not found' });
});

// ── Room code ────────────────────────────────────────────
function generateCode() {
  var words = ['TACO','PIZZA','STEAK','PASTA','SUSHI','CURRY','SALAD','BACON',
    'HONEY','MANGO','PEACH','LEMON','OLIVE','BREAD','BASIL','THYME'];
  var a = words[Math.floor(Math.random() * words.length)];
  var b = words[Math.floor(Math.random() * words.length)];
  return a + '-' + b;
}

// ── Rooms ────────────────────────────────────────────────
var rooms = {};

io.on('connection', function(socket) {
  console.log('Connected: ' + socket.id);

  socket.on('create-session', function(data, cb) {
    var code = generateCode();
    while (rooms[code]) code = generateCode();

    rooms[code] = {
      code: code,
      host: socket.id,
      players: [{ id: socket.id, name: data.name || 'Person 1' }],
      filters: data.filters || {},
      swipes: {},     // playerId -> { recipeId: true/false }
      done: {},       // playerId -> true when done swiping
      matches: [],    // recipe IDs everyone liked
      selectedMeals: [], // final 7 picked meals
      phase: 'waiting' // waiting, swiping, results, planning, grocery
    };

    socket.join(code);
    cb({ success: true, code: code });
    console.log('Session ' + code + ' created by ' + data.name);
  });

  socket.on('join-session', function(data, cb) {
    var code = data.code.toUpperCase();
    var room = rooms[code];

    if (!room) return cb({ success: false, error: 'Session not found!' });
    if (room.players.length >= 6) return cb({ success: false, error: 'Session is full!' });
    if (room.phase !== 'waiting') return cb({ success: false, error: 'Swiping already started!' });

    room.players.push({ id: socket.id, name: data.name || 'Person' });
    socket.join(code);
    cb({ success: true, code: code });

    io.to(code).emit('session-update', {
      players: room.players.map(function(p) { return p.name; }),
      phase: room.phase
    });
    console.log(data.name + ' joined ' + code);
  });

  socket.on('start-swiping', function(data) {
    var room = rooms[data.code];
    if (!room || socket.id !== room.host) return;

    room.phase = 'swiping';
    room.filters = data.filters || room.filters;

    io.to(data.code).emit('swiping-started', {
      filters: room.filters
    });
    console.log('Swiping started in ' + data.code);
  });

  socket.on('swipe', function(data) {
    var room = rooms[data.code];
    if (!room || room.phase !== 'swiping') return;

    if (!room.swipes[socket.id]) room.swipes[socket.id] = {};
    room.swipes[socket.id][data.recipeId] = data.liked;
  });

  socket.on('done-swiping', function(data) {
    var room = rooms[data.code];
    if (!room) return;

    room.done[socket.id] = true;

    // Check if everyone is done
    var allDone = true;
    for (var i = 0; i < room.players.length; i++) {
      if (!room.done[room.players[i].id]) { allDone = false; break; }
    }

    if (allDone) {
      // Calculate matches — recipes everyone liked
      var recipeIds = {};

      // Count likes per recipe
      for (var playerId in room.swipes) {
        for (var recipeId in room.swipes[playerId]) {
          if (room.swipes[playerId][recipeId]) {
            if (!recipeIds[recipeId]) recipeIds[recipeId] = 0;
            recipeIds[recipeId]++;
          }
        }
      }

      // Recipes that ALL players liked
      var totalPlayers = room.players.length;
      var perfectMatches = [];
      var partialMatches = []; // liked by at least half

      for (var rid in recipeIds) {
        if (recipeIds[rid] === totalPlayers) {
          perfectMatches.push(parseInt(rid));
        } else if (recipeIds[rid] >= Math.ceil(totalPlayers / 2)) {
          partialMatches.push({ id: parseInt(rid), likes: recipeIds[rid] });
        }
      }

      // Sort partial by likes descending
      partialMatches.sort(function(a, b) { return b.likes - a.likes; });

      // Get full recipe objects
      var matchedRecipes = perfectMatches.map(function(id) {
        var r = recipes.find(function(r) { return r.id === id; });
        return r ? Object.assign({}, r, { matchType: 'perfect' }) : null;
      }).filter(Boolean);

      var partialRecipes = partialMatches.map(function(m) {
        var r = recipes.find(function(r) { return r.id === m.id; });
        return r ? Object.assign({}, r, { matchType: 'partial', likes: m.likes }) : null;
      }).filter(Boolean);

      room.matches = matchedRecipes;
      room.partialMatches = partialRecipes;
      room.phase = 'results';

      io.to(data.code).emit('matches-ready', {
        perfect: matchedRecipes,
        partial: partialRecipes,
        totalPlayers: totalPlayers
      });

      console.log('Matches in ' + data.code + ': ' + perfectMatches.length + ' perfect, ' + partialMatches.length + ' partial');
    } else {
      // Notify others of progress
      var doneCount = Object.keys(room.done).length;
      io.to(data.code).emit('swipe-progress', {
        done: doneCount,
        total: room.players.length
      });
    }
  });

  socket.on('select-meals', function(data) {
    var room = rooms[data.code];
    if (!room) return;

    room.selectedMeals = data.mealIds || [];
    room.phase = 'grocery';

    // Build grocery list from selected meals
    var groceryMap = {};
    for (var i = 0; i < room.selectedMeals.length; i++) {
      var recipe = recipes.find(function(r) { return r.id === room.selectedMeals[i]; });
      if (!recipe) continue;
      for (var j = 0; j < recipe.ingredients.length; j++) {
        var ing = recipe.ingredients[j].toLowerCase().trim();
        if (!groceryMap[ing]) groceryMap[ing] = { item: recipe.ingredients[j], recipes: [] };
        groceryMap[ing].recipes.push(recipe.name);
      }
    }

    var groceryList = Object.values(groceryMap);
    // Sort alphabetically
    groceryList.sort(function(a, b) { return a.item.localeCompare(b.item); });

    var selectedRecipes = room.selectedMeals.map(function(id) {
      return recipes.find(function(r) { return r.id === id; });
    }).filter(Boolean);

    io.to(data.code).emit('grocery-list', {
      meals: selectedRecipes,
      groceries: groceryList
    });
  });

  socket.on('disconnect', function() {
    for (var code in rooms) {
      var room = rooms[code];
      var idx = room.players.findIndex(function(p) { return p.id === socket.id; });
      if (idx !== -1) {
        var name = room.players[idx].name;
        room.players.splice(idx, 1);
        io.to(code).emit('player-left', { name: name });
        if (room.players.length === 0) delete rooms[code];
        else {
          if (room.host === socket.id) room.host = room.players[0].id;
          io.to(code).emit('session-update', {
            players: room.players.map(function(p) { return p.name; }),
            phase: room.phase
          });
        }
      }
    }
  });
});

var PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', function() {
  console.log('');
  console.log('🍽️  Dinder is running on port ' + PORT + '!');
  console.log('');
  var interfaces = os.networkInterfaces();
  for (var name in interfaces) {
    var addrs = interfaces[name];
    for (var i = 0; i < addrs.length; i++) {
      if (addrs[i].family === 'IPv4' && !addrs[i].internal) {
        console.log('📱 On your phone, go to: http://' + addrs[i].address + ':' + PORT);
      }
    }
  }
  console.log('');
  console.log('Press Ctrl+C to stop.');
});
