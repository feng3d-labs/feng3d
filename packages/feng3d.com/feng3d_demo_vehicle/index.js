/// <reference path="feng3d.d.ts" />

Ammo().then(function (Ammo) {

	// - Global variables -
	var DISABLE_DEACTIVATION = 4;
	var TRANSFORM_AUX = new Ammo.btTransform();
	var ZERO_QUATERNION = new feng3d.Quaternion(0, 0, 0, 1);

	var engine = new feng3d.Engine();
	var scene = engine.scene;
	var camera = engine.camera;

	// Graphics variables
	var clock = -1;
	var materialDynamic, materialStatic, materialInteractive;

	// Physics variables
	var collisionConfiguration;
	var dispatcher;
	var broadphase;
	var solver;
	var physicsWorld;

	var syncList = [];

	// Keybord actions
	var actions = {};
	var keysActions = {
		"ArrowUp": 'acceleration',
		"ArrowDown": 'braking',
		"ArrowRight": 'left',
		"ArrowLeft": 'right'
	};

	// - Functions -

	function initGraphics() {

		camera.transform.x = -4.84;
		camera.transform.y = 4.39;
		camera.transform.z = -35.11;
		camera.transform.lookAt(new feng3d.Vector3(0.33, -0.40, 0.85));
		camera.gameObject.addComponent(feng3d.FPSController);

		scene.ambientColor = feng3d.Color4.fromUnit24(0x404040);
		scene.background = new feng3d.Color4(191 / 255, 209 / 255, 229 / 255);

		var dirLight = feng3d.serialization.setValue(new feng3d.GameObject(), {
			name: name,
			components: [{ __class__: "feng3d.Transform", rx: 30 },
			{ __class__: "feng3d.DirectionalLight", color: feng3d.Color3.fromUnit(0xffffff) },]
		});
		scene.gameObject.addChild(dirLight);

		materialDynamic = new feng3d.Material()
		materialDynamic.uniforms.u_diffuse = feng3d.Color4.fromUnit24(0xfca400);

		materialStatic = new feng3d.Material()
		materialStatic.uniforms.u_diffuse = feng3d.Color4.fromUnit24(0x999999);

		materialInteractive = new feng3d.Material()
		materialInteractive.uniforms.u_diffuse = feng3d.Color4.fromUnit24(0x990000);

		window.addEventListener('resize', onWindowResize, false);
		window.addEventListener('keydown', keydown);
		window.addEventListener('keyup', keyup);
	}

	function onWindowResize() {

		// camera.aspect = window.innerWidth / window.innerHeight;
		// camera.updateProjectionMatrix();

	}

	function initPhysics() {

		// Physics configuration
		collisionConfiguration = new Ammo.btDefaultCollisionConfiguration();
		dispatcher = new Ammo.btCollisionDispatcher(collisionConfiguration);
		broadphase = new Ammo.btDbvtBroadphase();
		solver = new Ammo.btSequentialImpulseConstraintSolver();
		physicsWorld = new Ammo.btDiscreteDynamicsWorld(dispatcher, broadphase, solver, collisionConfiguration);
		physicsWorld.setGravity(new Ammo.btVector3(0, -9.82, 0));
	}

	function getDelta() {
		old = clock;
		clock = Date.now() / 1000;
		if (old == -1) return 0;

		return clock - old;
	}

	function tick() {
		requestAnimationFrame(tick);
		var dt = getDelta();
		for (var i = 0; i < syncList.length; i++)
			syncList[i](dt);
		physicsWorld.stepSimulation(dt, 10);
	}

	function keyup(e) {
		if (keysActions[e.code]) {
			actions[keysActions[e.code]] = false;
			e.preventDefault();
			e.stopPropagation();
			return false;
		}
	}
	function keydown(e) {
		if (keysActions[e.code]) {
			actions[keysActions[e.code]] = true;
			e.preventDefault();
			e.stopPropagation();
			return false;
		}
	}

	function createBox(pos, quat, w, l, h, mass, friction) {
		var material = mass > 0 ? materialDynamic : materialStatic;
		var shape = new feng3d.CubeGeometry();
		shape.width = w;
		shape.height = l;
		shape.depth = h;

		var geometry = new Ammo.btBoxShape(new Ammo.btVector3(w * 0.5, l * 0.5, h * 0.5));

		if (!mass) mass = 0;
		if (!friction) friction = 1;

		var mesh = new feng3d.GameObject();
		var meshModel = mesh.addComponent(feng3d.MeshModel);
		meshModel.geometry = shape;
		meshModel.material = material;
		mesh.transform.position = pos;
		mesh.transform.orientation = quat;
		scene.gameObject.addChild(mesh);

		var transform = new Ammo.btTransform();
		transform.setIdentity();
		transform.setOrigin(new Ammo.btVector3(pos.x, pos.y, pos.z));
		transform.setRotation(new Ammo.btQuaternion(quat.x, quat.y, quat.z, quat.w));
		var motionState = new Ammo.btDefaultMotionState(transform);

		var localInertia = new Ammo.btVector3(0, 0, 0);
		geometry.calculateLocalInertia(mass, localInertia);

		var rbInfo = new Ammo.btRigidBodyConstructionInfo(mass, motionState, geometry, localInertia);
		var body = new Ammo.btRigidBody(rbInfo);

		body.setFriction(friction);
		//body.setRestitution(.9);
		//body.setDamping(0.2, 0.2);

		physicsWorld.addRigidBody(body);

		if (mass > 0) {
			body.setActivationState(DISABLE_DEACTIVATION);
			// Sync physics and graphics
			function sync(dt) {
				var ms = body.getMotionState();
				if (ms) {
					ms.getWorldTransform(TRANSFORM_AUX);
					var p = TRANSFORM_AUX.getOrigin();
					var q = TRANSFORM_AUX.getRotation();
					mesh.transform.x = p.x();
					mesh.transform.y = p.y();
					mesh.transform.z = p.z();
					mesh.transform.orientation = new feng3d.Quaternion(q.x(), q.y(), q.z(), q.w());
				}
			}

			syncList.push(sync);
		}
	}

	function createWheelMesh(radius, width) {

		var boxg = new feng3d.CubeGeometry();
		boxg.width = width * 1.5;
		boxg.height = radius * 1.75;
		boxg.depth = radius * 0.25;
		var box = new feng3d.GameObject();
		var boxmodel = box.addComponent(feng3d.MeshModel);
		boxmodel.geometry = boxg;
		boxmodel.material = materialInteractive;

		var t = new feng3d.CylinderGeometry();
		t.topRadius = radius;
		t.bottomRadius = radius;
		t.height = width;
		t.segmentsW = 24;
		t.segmentsH = 1;

		var mesh = new feng3d.GameObject();
		var meshModel = mesh.addComponent(feng3d.MeshModel);
		meshModel.geometry = t;
		meshModel.material = materialInteractive;
		mesh.addChild(box);

		scene.gameObject.addChild(mesh);
		return mesh;
	}

	function createChassisMesh(w, l, h) {

		var shape = new feng3d.CubeGeometry();
		shape.width = w;
		shape.height = l;
		shape.depth = h;

		var mesh = new feng3d.GameObject();
		var model = mesh.addComponent(feng3d.MeshModel);
		model.geometry = shape;
		model.material = materialInteractive;

		scene.gameObject.addChild(mesh);
		return mesh;
	}

	function createVehicle(pos, quat) {

		// Vehicle contants

		var chassisWidth = 1.8;
		var chassisHeight = .6;
		var chassisLength = 4;
		var massVehicle = 800;

		var wheelAxisPositionBack = -1;
		var wheelRadiusBack = .4;
		var wheelWidthBack = .3;
		var wheelHalfTrackBack = 1;
		var wheelAxisHeightBack = .3;

		var wheelAxisFrontPosition = 1.7;
		var wheelHalfTrackFront = 1;
		var wheelAxisHeightFront = .3;
		var wheelRadiusFront = .35;
		var wheelWidthFront = .2;

		var friction = 1000;
		var suspensionStiffness = 20.0;
		var suspensionDamping = 2.3;
		var suspensionCompression = 4.4;
		var suspensionRestLength = 0.6;
		var rollInfluence = 0.2;

		var steeringIncrement = .04;
		var steeringClamp = .5;
		var maxEngineForce = 2000;
		var maxBreakingForce = 100;

		// Chassis
		var geometry = new Ammo.btBoxShape(new Ammo.btVector3(chassisWidth * .5, chassisHeight * .5, chassisLength * .5));
		var transform = new Ammo.btTransform();
		transform.setIdentity();
		transform.setOrigin(new Ammo.btVector3(pos.x, pos.y, pos.z));
		transform.setRotation(new Ammo.btQuaternion(quat.x, quat.y, quat.z, quat.w));
		var motionState = new Ammo.btDefaultMotionState(transform);
		var localInertia = new Ammo.btVector3(0, 0, 0);
		geometry.calculateLocalInertia(massVehicle, localInertia);
		var body = new Ammo.btRigidBody(new Ammo.btRigidBodyConstructionInfo(massVehicle, motionState, geometry, localInertia));
		body.setActivationState(DISABLE_DEACTIVATION);
		physicsWorld.addRigidBody(body);
		var chassisMesh = createChassisMesh(chassisWidth, chassisHeight, chassisLength);

		// Raycast Vehicle
		var engineForce = 0;
		var vehicleSteering = 0;
		var breakingForce = 0;
		var tuning = new Ammo.btVehicleTuning();
		var rayCaster = new Ammo.btDefaultVehicleRaycaster(physicsWorld);
		var vehicle = new Ammo.btRaycastVehicle(tuning, body, rayCaster);
		vehicle.setCoordinateSystem(0, 1, 2);
		physicsWorld.addAction(vehicle);

		// Wheels
		var FRONT_LEFT = 0;
		var FRONT_RIGHT = 1;
		var BACK_LEFT = 2;
		var BACK_RIGHT = 3;
		var wheelMeshes = [];
		var wheelDirectionCS0 = new Ammo.btVector3(0, -1, 0);
		var wheelAxleCS = new Ammo.btVector3(-1, 0, 0);

		function addWheel(isFront, pos, radius, width, index) {

			var wheelInfo = vehicle.addWheel(
				pos,
				wheelDirectionCS0,
				wheelAxleCS,
				suspensionRestLength,
				radius,
				tuning,
				isFront);

			wheelInfo.set_m_suspensionStiffness(suspensionStiffness);
			wheelInfo.set_m_wheelsDampingRelaxation(suspensionDamping);
			wheelInfo.set_m_wheelsDampingCompression(suspensionCompression);
			wheelInfo.set_m_frictionSlip(friction);
			wheelInfo.set_m_rollInfluence(rollInfluence);

			wheelMeshes[index] = createWheelMesh(radius, width);
		}

		addWheel(true, new Ammo.btVector3(wheelHalfTrackFront, wheelAxisHeightFront, wheelAxisFrontPosition), wheelRadiusFront, wheelWidthFront, FRONT_LEFT);
		addWheel(true, new Ammo.btVector3(-wheelHalfTrackFront, wheelAxisHeightFront, wheelAxisFrontPosition), wheelRadiusFront, wheelWidthFront, FRONT_RIGHT);
		addWheel(false, new Ammo.btVector3(-wheelHalfTrackBack, wheelAxisHeightBack, wheelAxisPositionBack), wheelRadiusBack, wheelWidthBack, BACK_LEFT);
		addWheel(false, new Ammo.btVector3(wheelHalfTrackBack, wheelAxisHeightBack, wheelAxisPositionBack), wheelRadiusBack, wheelWidthBack, BACK_RIGHT);

		// Sync keybord actions and physics and graphics
		function sync(dt) {

			var speed = vehicle.getCurrentSpeedKmHour();

			breakingForce = 0;
			engineForce = 0;

			if (actions.acceleration) {
				if (speed < -1)
					breakingForce = maxBreakingForce;
				else engineForce = maxEngineForce;
			}
			if (actions.braking) {
				if (speed > 1)
					breakingForce = maxBreakingForce;
				else engineForce = -maxEngineForce / 2;
			}
			if (actions.left) {
				if (vehicleSteering < steeringClamp)
					vehicleSteering += steeringIncrement;
			}
			else {
				if (actions.right) {
					if (vehicleSteering > -steeringClamp)
						vehicleSteering -= steeringIncrement;
				}
				else {
					if (vehicleSteering < -steeringIncrement)
						vehicleSteering += steeringIncrement;
					else {
						if (vehicleSteering > steeringIncrement)
							vehicleSteering -= steeringIncrement;
						else {
							vehicleSteering = 0;
						}
					}
				}
			}

			vehicle.applyEngineForce(engineForce, BACK_LEFT);
			vehicle.applyEngineForce(engineForce, BACK_RIGHT);

			vehicle.setBrake(breakingForce / 2, FRONT_LEFT);
			vehicle.setBrake(breakingForce / 2, FRONT_RIGHT);
			vehicle.setBrake(breakingForce, BACK_LEFT);
			vehicle.setBrake(breakingForce, BACK_RIGHT);

			vehicle.setSteeringValue(vehicleSteering, FRONT_LEFT);
			vehicle.setSteeringValue(vehicleSteering, FRONT_RIGHT);

			var tm, p, q, i;
			var n = vehicle.getNumWheels();
			for (i = 0; i < n; i++) {
				vehicle.updateWheelTransform(i, true);
				tm = vehicle.getWheelTransformWS(i);
				p = tm.getOrigin();
				q = tm.getRotation();

				wheelMeshes[i].transform.x = p.x();
				wheelMeshes[i].transform.y = p.y();
				wheelMeshes[i].transform.z = p.z();
				wheelMeshes[i].transform.orientation = new feng3d.Quaternion(q.x(), q.y(), q.z(), q.w());
			}

			tm = vehicle.getChassisWorldTransform();
			p = tm.getOrigin();
			q = tm.getRotation();
			chassisMesh.transform.x = p.x();
			chassisMesh.transform.y = p.y();
			chassisMesh.transform.z = p.z();
			chassisMesh.transform.orientation = new feng3d.Quaternion(q.x(), q.y(), q.z(), q.w());
		}

		syncList.push(sync);
	}

	function createObjects() {

		createBox(new feng3d.Vector3(0, -0.5, 0), ZERO_QUATERNION, 75, 1, 75, 0, 2);

		var quaternion = new feng3d.Quaternion(0, 0, 0, 1);
		quaternion.fromAxisAngle(new feng3d.Vector3(1, 0, 0), -Math.PI / 18);
		createBox(new feng3d.Vector3(0, -1.5, 0), quaternion, 8, 4, 10, 0);

		var size = .75;
		var nw = 8;
		var nh = 6;
		for (var j = 0; j < nw; j++)
			for (var i = 0; i < nh; i++)
				createBox(new feng3d.Vector3(size * j - (size * (nw - 1)) / 2, size * i, 10), ZERO_QUATERNION, size, size, size, 10);

		createVehicle(new feng3d.Vector3(0, 4, -20), ZERO_QUATERNION);
	}

	// - Init -
	initGraphics();
	initPhysics();
	createObjects();
	tick();

});
